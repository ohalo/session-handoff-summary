#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""会话摘要自动入库（session-handoff-summary 插件的 obsidian-wiki 镜像助手）。

用户已明确授权（2026-12-03）：会话摘要进入 obsidian-wiki 治理库后**不需要人工审核，
默认通过**；后续要改可随时用 `kb edit --set` / `kb history` / `kb undo` 变更。

流程（严格限定在本次 source_id 产生的行，绝不触碰用户 /kb-ingest 的文章队列）：
  add → extract（Ollama 抽取声明）→ 存疑声明挂上「本摘要原文」作为出处摘录
      → store.publish(actor=pipeline) 发布本源的 claims / relations / entities
      → render_entity_page 渲染主题页
闸门未被绕过：存疑必挂出处由「以摘要原文为摘录」满足；发布走官方管线发布原语
store.publish（与 auto_publish 同一条路），审计事件里记录授权理由。

## 为什么自带抽取提示词（v1.1.0 修复）
obsidian-wiki 的 EXTRACT_SYSTEM 是**中文百科**抽取引擎，etype 只有
insect/animal/plant/food/place/… ，rtype 只有 borders/capital/diet/predator/… 。
一篇讲插件开发的会话摘要在这个词表里没有合法槽位，本地 7B 模型会直接输出 `{}`
（实测 done_reason=stop、eval_count=2），而官方 run_extraction 把「空载荷」判为
成功 → extract_status='done' + extract_error 为空 → 图谱永远空白且无人知晓。
本文件把 extract_article 换成**会话/软件工程领域**的提示词后仍调用官方
run_extraction（状态机、事务、纠错与事件记录全部复用上游），并在外层加一道
「零实体零声明即失败」的闸门，把静默失败变成可见的 failed 状态。

用法：
  python3 kb_auto_publish.py --wiki-dir <fork仓库目录> --vault <vault路径> \
      --title "会话摘要 …" --file <摘要md路径> [--source-tag session-handoff] [--json]
  # 回填重跑某个已入库的源（只清理该源自己的 pending 行）：
  python3 kb_auto_publish.py … --source-id 1
退出码：0 成功；3 抽取异常；4 抽取为空（已标记 failed，可 --source-id 重跑）。
输出：单行 JSON 统计（含 raw_head 便于排障）。
"""
import argparse
import json
import sys
from pathlib import Path

# rtype 只用上游 REL_TYPES 里的合法值，避免被静默降级成 "related"。
# etype 上游不做枚举校验（自由文本），这里给出软件工程领域的推荐词表。
SESSION_EXTRACT_SYSTEM = """你是「会话交接摘要」的知识抽取引擎，服务对象是本地开发知识库（Obsidian + SQLite 图谱）。
输入是一篇 AI 编程会话的交接摘要，内容通常是：在开发什么软件/插件、做了哪些决定、改动了哪些文件与配置、留下什么坑与下一步。
只输出一个 JSON 对象，不输出任何其他文字。

JSON 结构：
{
  "entities": [
    {"name": "实体规范名", "etype": "类型", "summary": "一句话定义", "aliases": ["别名"], "parent": "上位实体名或空"}
  ],
  "relations": [
    {"src": "实体A", "rtype": "关系类型", "dst": "实体B", "quote": "支撑该关系的原文摘录"}
  ],
  "claims": [
    {"entity": "实体名", "predicate": "属性名", "value": "属性值", "certainty": "certain|uncertain", "quote": "支撑该声明的原文摘录，没有则留空"}
  ]
}

etype 从这些里选：software/plugin/module/tool/model/file/path/config/parameter/service/concept/organization/person/other
rtype 从这些里选（只能用这些，写成别的会被系统降级成 related）：is_a(是一种)/part_of(是其中一部分)/has_part(拥有)/located_in(位于)/uses(使用)/produces(产生)/member_of(隶属)/related(相关)
  · 插件/模块 是一种 software/plugin → is_a
  · 文件属于某目录、配置项属于某文件 → part_of
  · 某物使用某模型/某工具/某服务 → uses（例："摘要抽取 uses qwen2.5:7b-instruct"）
  · 某流程产出某文件 → produces
  · 拿不准就用 related，不要硬造

抽取规则（非常重要）：
0. 实体名用摘要里出现的原文写法（包名、文件名、模型名保留原样，如 `@local/session-handoff-summary`、`kb.db`）；同一个实体全文只用一个名字。
1. entities 必须包含摘要的主角（那个被开发的软件/插件）以及它操作的关键对象（文件、路径、配置、模型）。
2. 路径/目录/文件名要作为 file 或 path 类实体抽出来，并尽量用 part_of 挂到它的上级目录或所属项目上——这是关系图最主要的骨架。
3. claims 是**最重要的产出，必须 8 条以上**：「会话目标」「关键结论与决定」「涉及文件与路径」「未完成与下一步」每个小节至少贡献 2 条。
4. **predicate 必须取自原句里逐字出现过的词**，不能是我们自己造的分类标签。顺序是：先挑定原句 → 再从这句里挑一个名词当 predicate → value 用这句话里的另一个成分。
   ✓ {"predicate":"发布方式","value":"自动发布","quote":"摘要默认**自动发布**至 obsidian-wiki（用户授权），走 store.publish 管线"} —— "发布"在原句里
   ✓ {"predicate":"超时","value":"17min","quote":"后台监控（17min超时）尚未回报"} —— "超时"在原句里
   ✓ {"predicate":"provider","value":"holographic","quote":"Mnemon 实际 provider 为 **holographic**（纯 JSON 文件存储）"} —— "provider"在原句里
   ✗ {"predicate":"决定","value":"自动发布","quote":"摘要默认自动发布至 obsidian-wiki"} —— "决定"在原句里根本没有，系统判「属性名与出处不符」
   禁用 predicate（除非该词逐字出现在你选的 quote 里）：决定 / 结论 / 下一步 / 上限 / 路径 / 模型 / 状态 / 用途 / 触发条件。
5. quote 是从摘要里**逐字照抄的完整原句**（整条 bullet 连标点），必须同时包含 value 的内容和 predicate 的核心词；原句太短就把所在小节的标题一起并进 quote。
6. certainty 判定："certain"=摘要以既定事实口吻陈述（版本号、路径、已确认的结论）；"uncertain"=带计划、猜测、待验证口吻（下一步、尚未回报、可能需要）。
7. 判"确定"却没有 quote 的会被自动降为存疑，所以想保持 certain 就必须给出原句。
8. 目标数量：entities 5~20 条、relations 3~15 条、claims 8~30 条。这是开发会话，**一定有东西可抽**；输出空的 {"entities":[]} 只会让知识图谱空白，等于白做。"""


def _make_session_extractor(llm):
    """返回替换 llm.extract_article 的函数：同签名、同返回结构，只换领域提示词。"""

    def extract_article_session(title, content, max_chars=3000, lessons=""):
        system = SESSION_EXTRACT_SYSTEM
        text = (lessons or "").strip()
        if text:
            system += "\n\n## 既往人工纠错教训（本次抽取必须避免重犯，列出的错误值不得再次输出）\n" + text
        user = "会话交接摘要标题：%s\n\n摘要内容：\n%s" % (title, (content or "")[:max_chars])
        raw = llm.chat(system, user, timeout=900)
        data = llm.parse_json_loose(raw)
        if isinstance(data, str):  # 极少数模型把 JSON 又包了一层字符串
            data = llm.parse_json_loose(data)
        if data is None:
            raise ValueError("抽取失败：LLM 未返回结果")
        if not isinstance(data, dict):
            raise ValueError("抽取结果不是 JSON 对象: %r" % type(data).__name__)
        out = {"entities": [], "relations": [], "claims": []}
        extract_article_session.last_raw = raw or ""
        for e in data.get("entities", [])[:40]:
            if isinstance(e, dict) and e.get("name"):
                out["entities"].append({
                    "name": str(e["name"]).strip()[:60],
                    "etype": str(e.get("etype") or "concept")[:20],
                    "summary": str(e.get("summary") or "")[:300],
                    "aliases": [str(a).strip()[:60] for a in (e.get("aliases") or [])[:6] if str(a).strip()],
                    "parent": str(e.get("parent") or "").strip()[:60],
                })
        for r in data.get("relations", [])[:60]:
            if isinstance(r, dict) and r.get("src") and r.get("dst") and r.get("rtype"):
                out["relations"].append({
                    "src": str(r["src"]).strip()[:60],
                    "dst": str(r["dst"]).strip()[:60],
                    "rtype": str(r["rtype"]).strip()[:20],
                    "quote": str(r.get("quote") or "")[:500],
                })
        for c in data.get("claims", [])[:80]:
            if isinstance(c, dict) and c.get("entity") and c.get("predicate") and c.get("value"):
                cert = str(c.get("certainty") or "uncertain").strip()
                if cert not in ("certain", "uncertain"):
                    cert = "uncertain"
                quote = str(c.get("quote") or "").strip()
                if cert == "certain" and not quote:
                    cert = "uncertain"
                out["claims"].append({
                    "entity": str(c["entity"]).strip()[:60],
                    "predicate": str(c["predicate"]).strip()[:30],
                    "value": str(c["value"]).strip()[:200],
                    "certainty": cert,
                    "quote": quote[:500],
                })
        return out

    return extract_article_session


def _purge_source_pending(vault, sid):
    """回填重跑前清理：**只删本源（source_id=sid）产生的行**，绝不触碰别的源。

    claims / relations 不分状态全删（含已 publish 成 confirmed 的）——否则重跑会把
    同一篇摘要的声明堆积成双份。entities 只删「清理后已不被任何 claim/relation 引用、
    且不被其他源引用、且仍是 pending」的孤儿，confirmed 的实体一律保留。
    """
    from obsidian_wiki.kb import db

    conn = db.connect(vault)
    removed = {"claims": 0, "relations": 0, "entities": 0}
    try:
        with conn:
            removed["claims"] = conn.execute(
                "DELETE FROM claims WHERE source_id=?", (sid,)).rowcount
            removed["relations"] = conn.execute(
                "DELETE FROM relations WHERE source_id=?", (sid,)).rowcount
            cur = conn.execute(
                "DELETE FROM entities WHERE status='pending' "
                "AND id NOT IN (SELECT entity_id FROM claims) "
                "AND id NOT IN (SELECT src_id FROM relations) "
                "AND id NOT IN (SELECT dst_id FROM relations) "
                "AND id NOT IN (SELECT entity_id FROM source_entities WHERE source_id<>?)", (sid,))
            removed["entities"] = cur.rowcount
            # 本源与这些实体的关联也要一并撤掉，否则 source_entities 会留下幽灵引用
            conn.execute("DELETE FROM source_entities WHERE source_id=?", (sid,))
    finally:
        conn.close()
    return removed


def main() -> int:
    ap = argparse.ArgumentParser(description="session-handoff summary auto-publish (scoped to one source)")
    ap.add_argument("--wiki-dir", required=True, help="obsidian-wiki fork 仓库目录（import obsidian_wiki 用）")
    ap.add_argument("--vault", required=True)
    ap.add_argument("--title", required=True)
    ap.add_argument("--file", required=True, help="摘要 markdown 文件路径")
    ap.add_argument("--source-tag", default="session-handoff")
    ap.add_argument("--source-id", type=int, default=0,
                    help="回填：复用已存在的 source id（先清理其 pending 行再重抽），0=新建")
    ap.add_argument("--force-reason", default="用户已授权：会话摘要默认通过，无需人工审核（2026-12-03）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    sys.path.insert(0, str(Path(args.wiki_dir)))
    from obsidian_wiki.kb import db, extract, govern, llm, render, store  # noqa: E402

    vault = Path(args.vault)
    content = Path(args.file).read_text(encoding="utf-8")
    stats = {"source_id": None, "extraction": None, "claims": {}, "relations": {}, "entities": {},
             "pages": [], "purged": None, "errors": []}

    if args.source_id:
        conn = db.connect(vault)
        try:
            row = conn.execute("SELECT id FROM sources WHERE id=?", (args.source_id,)).fetchone()
        finally:
            conn.close()
        if not row:
            stats["errors"].append("source not found: %s" % args.source_id)
            print(json.dumps(stats, ensure_ascii=False))
            return 2
        sid = args.source_id
        stats["purged"] = _purge_source_pending(vault, sid)
    else:
        sid = extract.enqueue_source(vault, title=args.title, content=content, source=args.source_tag)
    stats["source_id"] = sid
    quote_excerpt = content[:800]

    # 抽取：换成会话领域提示词后仍走官方 run_extraction（复用其状态机/事务/事件）。
    session_extractor = _make_session_extractor(llm)
    llm.extract_article = session_extractor
    try:
        stats["extraction"] = extract.run_extraction(vault, sid)
    except Exception as exc:  # noqa: BLE001
        stats["errors"].append("extract: %s" % exc)
        print(json.dumps(stats, ensure_ascii=False))
        return 3

    ext = stats["extraction"] or {}
    stats["raw_head"] = (getattr(session_extractor, "last_raw", "") or "")[:200]

    # 空结果闸门：上游把「模型只吐 {}」当成功标 done，这里改判 failed 让问题可见。
    if not (ext.get("entities") or ext.get("claims") or ext.get("relations")):
        conn = db.connect(vault)
        try:
            conn.execute("UPDATE sources SET extract_status='failed', extract_error=? WHERE id=?",
                         ("empty-extraction: 模型未抽到任何实体/声明（多为提示词领域不匹配；"
                          "可 --source-id %d 重跑）" % sid, sid))
            conn.commit()
        finally:
            conn.close()
        stats["errors"].append("empty-extraction: 0 entities / 0 claims / 0 relations")
        print(json.dumps(stats, ensure_ascii=False))
        return 4

    conn = db.connect(vault)
    try:
        claim_ids = [r["id"] for r in conn.execute("SELECT id FROM claims WHERE source_id=?", (sid,)).fetchall()]
        rel_ids = [r["id"] for r in conn.execute("SELECT id FROM relations WHERE source_id=?", (sid,)).fetchall()]
        entity_ids = sorted({r["entity_id"] for r in conn.execute("SELECT entity_id FROM claims WHERE source_id=?", (sid,)).fetchall()}
                            | {v for r in conn.execute("SELECT src_id, dst_id FROM relations WHERE source_id=?", (sid,)).fetchall() for v in (r["src_id"], r["dst_id"])})
    finally:
        conn.close()

    # 存疑/争议声明先以摘要原文作为出处摘录（满足红线：存疑必挂出处）
    for cid in claim_ids:
        conn = db.connect(vault)
        try:
            row = conn.execute("SELECT certainty, quote, extra_sources FROM claims WHERE id=?", (cid,)).fetchone()
        finally:
            conn.close()
        if row and row["certainty"] in ("uncertain", "disputed") and not (row["quote"] or "").strip():
            try:
                govern.add_evidence(vault, cid, quote=quote_excerpt, actor="pipeline", note="会话摘要原文即出处（session-handoff 自动挂证）")
            except Exception as exc:  # noqa: BLE001
                stats["errors"].append("evidence claim %s: %s" % (cid, exc))

    publish_reason = "session-handoff 默认通过（用户授权，无需人审；可 kb edit/undo 变更）：%s" % args.force_reason
    for kind, table, ids in (("claim", "claims", claim_ids), ("relation", "relations", rel_ids), ("entity", "entities", entity_ids)):
        ok = 0
        for rid in ids:
            try:
                store.publish(vault, kind, rid, actor="pipeline", reason=publish_reason)
                ok += 1
            except Exception as exc:  # noqa: BLE001
                stats["errors"].append("publish %s %s: %s" % (kind, rid, exc))
        stats[table] = {"total": len(ids), "published": ok}

    for eid in entity_ids:
        try:
            page = render.render_entity_page(vault, eid)
            stats["pages"].append(str(page))
        except Exception as exc:  # noqa: BLE001
            stats["errors"].append("page entity %s: %s" % (eid, exc))

    print(json.dumps(stats, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
