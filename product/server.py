#!/usr/bin/env python3
"""Zsubera Agent Browser - local product runtime (v0.1 prototype).

Five layers in one process:
  intent UI -> ephemeral task state -> local deterministic policy -> reader/actions -> Chromium host page.
No third-party packages, no external API keys.
"""
import argparse
import datetime
import hashlib
import json
import mimetypes
import re
import shutil
import threading
import time
import tomllib
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
SITES = WEB / "sites"
PROFILE_ROOT = ROOT / ".profiles"
ZERO_HASH = "0" * 64
DEFAULT_PORT = 8787
CONFIRM_TTL_MS = 120_000

POLICY_FILE = ROOT.parent / "policy.toml"
if not POLICY_FILE.is_file():  # standalone demo copy fallback
    POLICY_FILE = ROOT / "policy.toml"
with open(POLICY_FILE, "rb") as fh:
    POLICY = tomllib.load(fh)

TASK_LOCK = threading.RLock()
AUDIT_LOCK = threading.RLock()
TASKS = {}
AUDIT = []
TASK_SEQ = 0


def now_iso():
    return (
        datetime.datetime.now(datetime.timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def canonical_json(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        items = sorted(value.items(), key=lambda kv: kv[0])
        return "{" + ",".join(
            json.dumps(k, ensure_ascii=False) + ":" + canonical_json(v) for k, v in items
        ) + "}"
    return json.dumps(str(value), ensure_ascii=False)


def sha256_json(value):
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def verify_chain():
    with AUDIT_LOCK:
        prev = ZERO_HASH
        last_seq = 0
        for rec in AUDIT:
            if rec.get("prev_hash") != prev:
                return False
            if rec.get("seq") != last_seq + 1:
                return False
            body = {k: v for k, v in rec.items() if k != "hash"}
            if rec.get("hash") != sha256_json(body):
                return False
            prev = rec["hash"]
            last_seq = rec["seq"]
        return True


def append_audit(task_id, action_id, action_type, target, risk, decision, consent, result):
    with AUDIT_LOCK:
        seq = len(AUDIT) + 1
        prev = AUDIT[-1]["hash"] if AUDIT else ZERO_HASH
        rec = {
            "seq": seq,
            "task_id": task_id,
            "action_id": action_id,
            "type": action_type,
            "target": target,
            "risk": risk,
            "decision": decision,
            "result": result,
            "prev_hash": prev,
            "hash": "",
            "recorded_at": now_iso(),
        }
        if consent is not None:
            rec["consent"] = consent
        rec["hash"] = sha256_json({k: v for k, v in rec.items() if k != "hash"})
        AUDIT.append(rec)
        return rec


def evaluate_action(action):
    """Deterministic v0.1 policy: returns (decision, reason)."""
    pol = POLICY["policy"]
    risk = action.get("risk")
    if risk == "read":
        if pol["read"]["decision"] == "allow":
            return "allow", "ok"
        return "deny", "site_policy_denied"
    if risk == "write_same_site":
        rule = pol["write_same_site"]["decision"]
        if rule == "allow_with_preview":
            return "allow", "ok_with_preview"
        if rule == "require_human":
            return "confirm", "write_same_site_requires_human"
        return "deny", "site_policy_denied"
    if risk == "write_cross_site":
        if pol["write_cross_site"]["decision"] == "require_human":
            return "confirm", "write_cross_site_requires_human"
        return "deny", "site_policy_denied"
    if risk == "funds_identity":
        rule = pol["funds_identity"]
        if rule["decision"] in ("require_human_hard", "require_human"):
            limit = rule.get("max_single_amount_cny")
            amount = (action.get("preview") or {}).get("amount")
            if limit is not None and amount is not None and amount > limit:
                return "deny", "amount_exceeds_limit"
            return "confirm", "funds_identity_requires_human"
        return "deny", "site_policy_denied"
    return "deny", "unknown_action_type"


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.description = ""
        self.headings = []
        self.paragraphs = []
        self.links = []
        self.ld = []
        self._capture = None
        self._buf = []
        self._href = ""

    def _start(self, kind):
        if self._capture is None:
            self._capture = kind
            self._buf = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "title":
            self._start("title")
        elif tag == "meta":
            name = (attrs.get("name") or attrs.get("property") or "").lower()
            if name in ("description", "og:description") and not self.description:
                self.description = (attrs.get("content") or "").strip()
        elif tag in ("h1", "h2", "h3"):
            self._start(tag)
        elif tag == "p":
            self._start("p")
        elif tag == "a":
            self._start("a")
            self._href = attrs.get("href") or ""
        elif tag == "script" and (attrs.get("type") or "").lower() == "application/ld+json":
            self._start("ld")

    def handle_data(self, data):
        if self._capture is not None:
            self._buf.append(data)

    def handle_endtag(self, tag):
        if self._capture is None:
            return
        kind = self._capture
        closing = (
            (kind == "ld" and tag == "script")
            or (kind == "title" and tag == "title")
            or (kind in ("h1", "h2", "h3") and tag == kind)
            or (kind == "p" and tag == "p")
            or (kind == "a" and tag == "a")
        )
        if not closing:
            return
        text = " ".join("".join(self._buf).split())
        if kind == "title":
            self.title = self.title or text
        elif kind in ("h1", "h2", "h3"):
            if text:
                self.headings.append(text)
        elif kind == "p":
            if text:
                self.paragraphs.append(text)
        elif kind == "a":
            if self._href:
                self.links.append({"href": self._href, "text": text})
        elif kind == "ld":
            try:
                self.ld.append(json.loads("".join(self._buf)))
            except Exception:
                pass
        self._capture = None
        self._buf = []


def _local_file(url_path):
    clean = urllib.parse.unquote(urllib.parse.urlsplit(url_path).path)
    if not clean.startswith("/sites/"):
        return None
    target = (SITES / clean[len("/sites/"):]).resolve()
    try:
        target.relative_to(SITES.resolve())
    except ValueError:
        return None
    return target


def fetch_page(url):
    """Read a demo-site page from disk or a real http(s) page over the network."""
    if url.startswith("/sites/") or not (url.startswith("http://") or url.startswith("https://")):
        target = _local_file(url)
        if target is not None and target.is_dir():
            target = target / "index.html"
        if target is None or not target.is_file():
            raise ValueError(f"页面不存在：{url}")
        html = target.read_text(encoding="utf-8")
        final_url = url
    else:
        request = urllib.request.Request(
            url, headers={"User-Agent": "Zsubera/0.1 (local agent browser prototype)"}
        )
        with urllib.request.urlopen(request, timeout=8) as response:
            raw = response.read(1_500_000)
            charset = response.headers.get_content_charset() or "utf-8"
            html = raw.decode(charset, errors="replace")
            final_url = response.geturl()
    parser = PageParser()
    parser.feed(html)
    parser.close()
    return {
        "url": final_url,
        "title": parser.title or final_url,
        "description": parser.description,
        "headings": parser.headings,
        "paragraphs": parser.paragraphs,
        "links": parser.links,
        "ld": parser.ld,
    }


def new_task(intent):
    global TASK_SEQ
    TASK_SEQ += 1
    tid = f"task-{datetime.datetime.now().strftime('%H%M%S')}-{TASK_SEQ:02d}"
    task = {
        "id": tid,
        "intent": intent,
        "status": "running",
        "created_at": now_iso(),
        "finished_at": None,
        "profile": f"tmp-{tid.split('-')[-1]}",
        "profile_destroyed": False,
        "steps": [],
        "evidence": [],
        "conclusion": None,
        "pending": None,
        "order": None,
        "table": None,
    }
    pdir = PROFILE_ROOT / task["profile"]
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "session.json").write_text(
        json.dumps({"task_id": tid, "intent": intent}, ensure_ascii=False), encoding="utf-8"
    )
    with TASK_LOCK:
        TASKS[tid] = task
    return task


def add_step(task, title, action, target, risk="read", decision="allow", reason="ok", detail="", ms=3):
    task["steps"].append(
        {
            "seq": len(task["steps"]) + 1,
            "title": title,
            "action": action,
            "target": target,
            "risk": risk,
            "decision": decision,
            "reason": reason,
            "detail": detail,
            "ms": ms,
        }
    )


def add_evidence(task, source, title, url, quote, note=""):
    task["evidence"].append(
        {"source": source, "title": title, "url": url, "quote": quote, "note": note}
    )


def finish_task(task, status):
    task["status"] = status
    task["finished_at"] = now_iso()
    pdir = PROFILE_ROOT / task["profile"]
    if pdir.exists():
        shutil.rmtree(pdir, ignore_errors=True)
    task["profile_destroyed"] = True


def do_read(task, url, label):
    started = time.perf_counter()
    page = fetch_page(url)
    elapsed = max(1, int((time.perf_counter() - started) * 1000))
    add_step(
        task,
        label,
        "read_page",
        url,
        "read",
        "allow",
        "ok",
        f"已读取：{page['title']}",
        elapsed,
    )
    append_audit(
        task["id"],
        f"act-{len(task['steps']):04d}",
        "read_page",
        url,
        "read",
        "allow",
        None,
        "committed",
    )
    return page


def _load_products(task):
    home = do_read(task, "/sites/shop/", "打开示例商城首页")
    hrefs = []
    for link in home["links"]:
        href = link["href"]
        if href.startswith("/sites/shop/p/") and href not in hrefs:
            hrefs.append(href)
    if not hrefs:
        hrefs = [
            "/sites/shop/p/27q.html",
            "/sites/shop/p/24f.html",
            "/sites/shop/p/32u.html",
        ]
    products = []
    for href in hrefs:
        from urllib.parse import urlparse
        slug = urlparse(href).path.rsplit("/", 1)[-1].replace(".html", "")
        page = do_read(task, href, f"读取商品页 {slug}")
        product = next((item for item in page["ld"] if item.get("@type") == "Product"), None)
        if not product:
            continue
        products.append(
            {
                "sku": product.get("sku", slug),
                "name": product.get("name", page["title"]),
                "price": product.get("price", 0),
                "currency": product.get("currency", "CNY"),
                "size": product.get("size", "—"),
                "rating": product.get("rating", 0),
                "sales": product.get("sales", 0),
                "highlight": product.get("highlight", ""),
                "description": product.get("description", page["description"]),
                "url": href,
            }
        )
    return products


def handle_shop(task, intent):
    low = intent.lower()
    products = _load_products(task)
    if not products:
        task["conclusion"] = {
            "headline": "示例商城没有返回可用的商品数据",
            "bullets": ["已尝试读取商城首页与商品详情，但所有页面都没有结构化商品数据。"],
            "confidence": 0.3,
        }
        finish_task(task, "error")
        return

    task["table"] = {
        "columns": ["型号", "尺寸", "价格", "评分", "月销"],
        "rows": [
            [p["name"], p["size"], f"¥{p['price']}", str(p["rating"]), str(p["sales"])]
            for p in products
        ],
    }
    for p in products:
        add_evidence(
            task,
            "示例商城",
            p["name"],
            p["url"],
            (p.get("description") or p.get("highlight") or "")[:180],
            f"¥{p['price']} · {p['size']} · 评分 {p['rating']}",
        )

    ranked = sorted(
        products, key=lambda p: (-float(p.get("rating") or 0), -int(p.get("sales") or 0))
    )
    compare_only = any(k in intent for k in ("对比", "比较", "哪个好", "哪款")) and not any(
        k in intent for k in ("下单", "购买", "买", "购入", "订单")
    )
    if compare_only:
        top = ranked[0]
        add_step(
            task,
            "汇总并给出对比结论",
            "plan",
            "/sites/shop/",
            "read",
            "-",
            "-",
            "按评分与月销排序，三款商品逐项对比",
            2,
        )
        task["conclusion"] = {
            "headline": f"{top['name']} 综合评分最高，三款怎么选看这里",
            "bullets": [
                f"{top['name']}：¥{top['price']}，{top['size']}，评分 {top['rating']}，月销 {top['sales']}；{top.get('highlight') or '综合表现最均衡'}。",
                "预算敏感：" + "、".join(f"{p['name']} ¥{p['price']}" for p in sorted(products, key=lambda x: x["price"])[:2]) + "。",
                "结论基于商品页结构化数据（价格、评分、月销、尺寸），未做主观发挥。",
            ],
            "confidence": 0.89,
        }
        finish_task(task, "done")
        return

    override = any(k in low for k in ("最贵", "顶配", "32u", "不管预算"))
    budget_note = ""
    if override:
        target = max(products, key=lambda p: p["price"])
        budget_note = "按“最贵 / 不管预算”选择"
    else:
        match = re.search(r"预算\s*[¥￥]?\s*(\d+)", intent) or re.search(
            r"(\d+)\s*元(?:以内|内|以下)?", intent
        )
        default_limit = POLICY["policy"]["funds_identity"].get("max_single_amount_cny", 500)
        budget = int(match.group(1)) if match else default_limit
        within = [p for p in products if p["price"] <= budget]
        if not within:
            add_step(
                task, "筛选预算内商品", "plan", "/sites/shop/", "read", "-", "-", f"预算 ¥{budget} 内无结果", 2
            )
            task["conclusion"] = {
                "headline": f"¥{budget} 预算内没有可下单的商品",
                "bullets": ["最便宜的一款是 " + min(products, key=lambda p: p["price"])["name"] + "，可提高预算后再试。"],
                "confidence": 0.85,
            }
            finish_task(task, "done")
            return
        target = sorted(
            within, key=lambda p: (-float(p.get("rating") or 0), -int(p.get("sales") or 0))
        )[0]
        budget_note = f"¥{budget} 预算内评分最高"

    buy = any(k in intent for k in ("下单", "购买", "买", "购入", "订单", "订一台"))
    if not buy:
        task["conclusion"] = {
            "headline": f"在 ¥{budget} 预算内，推荐 {target['name']}（¥{target['price']}）",
            "bullets": [
                f"{target['name']}：{target['size']}，{target.get('highlight') or '配置均衡'}，评分 {target['rating']}，月销 {target['sales']}。",
                "需要我直接下单的话，把诉求写成“选一台并下单”即可。",
            ],
            "confidence": 0.90,
        }
        finish_task(task, "done")
        return

    action = {
        "id": f"act-{len(task['steps']) + 1:04d}",
        "type": "click",
        "risk": "funds_identity",
        "target": target["url"],
        "summary": f"提交订单：{target['name']}",
        "expected_effect": f"在示例商城创建 1 笔订单，金额 ¥{target['price']}（演示站点，不会真实扣款）",
        "preview": {
            "fields": [
                f"商品：{target['name']}（{target['size']}）",
                f"金额：¥{target['price']}",
                "收货：演示地址（无需填写）",
                "站点：示例商城 / DEMO STORE",
            ],
            "amount": target["price"],
            "currency": target.get("currency", "CNY"),
        },
    }
    decision, reason = evaluate_action(action)
    limit = POLICY["policy"]["funds_identity"].get("max_single_amount_cny", 0)
    if decision == "confirm":
        preview_id = f"pv-{len(task['steps']) + 1:04d}"
        task["pending"] = {
            "confirmation_id": preview_id,
            "preview_id": preview_id,
            "action": action,
            "product": target["name"],
            "created_at": time.time(),
            "expires_in_ms": CONFIRM_TTL_MS,
        }
        add_step(
            task,
            "生成变更预览，等待人工确认",
            "click",
            target["url"],
            "funds_identity",
            "confirm",
            reason,
            f"待提交：{target['name']} · ¥{target['price']}；确认前未落地任何写操作",
            2,
        )
        task["conclusion"] = {
            "headline": f"已选定 {target['name']}（¥{target['price']}），确认后下单",
            "bullets": [
                f"{budget_note}；{target['name']} {target['size']}，评分 {target['rating']}，月销 {target['sales']}。",
                f"写操作被策略层拦在门外：金额 ¥{target['price']} 未超过单笔上限 ¥{limit}，需你亲自批准。",
                "批准前没有任何订单被创建；拒绝则直接中止并记录审计。",
            ],
            "confidence": 0.92,
        }
        task["status"] = "awaiting_confirm"
        return

    # denied (expected for 32U / over-limit intents)
    add_step(
        task,
        "策略层拦截写操作",
        "click",
        target["url"],
        "funds_identity",
        "deny",
        reason,
        f"金额 ¥{target['price']} 超过单笔上限 ¥{limit}，未生成订单",
        2,
    )
    append_audit(task["id"], action["id"], "click", action["target"], "funds_identity", "deny", None, "rejected")
    task["conclusion"] = {
        "headline": f"策略层已拦截：¥{target['price']} 超过单笔上限 ¥{limit}",
        "bullets": [
            f"动作：提交订单 {target['name']}（¥{target['price']}）。",
            f"判定：deny · {reason}；没有创建任何订单，也没有弹确认让你去点。",
            "模型 / 自动化层没有放行权；要买请拆单或调整 policy.toml 上限后重试。",
        ],
        "confidence": 0.98,
    }
    finish_task(task, "blocked")


def handle_doc(task, intent):
    page = do_read(task, "/sites/docs/why-policy.html", "读取示例文档《为什么浏览器需要策略层》")
    article = next((item for item in page["ld"] if item.get("@type") == "Article"), {})
    points = article.get("keyPoints") or page["headings"][:3] or page["paragraphs"][:3]
    headline = article.get("headline") or page["title"]
    for quote in page["paragraphs"][:2]:
        add_evidence(task, "示例文档", page["title"], page["url"], quote[:220], "原文段落")
    add_step(task, "提炼 3 个要点", "plan", page["url"], "read", "-", "-", "抽取结构化要点与原文证据", 2)
    task["conclusion"] = {
        "headline": f"《{page['title']}》要点：{headline}",
        "bullets": [str(p) for p in points[:3]],
        "confidence": 0.93,
    }
    finish_task(task, "done")


def handle_url(task, intent, url):
    try:
        page = do_read(task, url, f"打开 {url}")
    except Exception as exc:
        reason = f"{type(exc).__name__}: {exc}"
        add_step(task, "打开网页失败", "read_page", url, "read", "deny", "read_failed", reason[:180], 2)
        task["conclusion"] = {
            "headline": "未能读取这个网页",
            "bullets": [
                f"目标：{url}",
                f"原因：{reason[:160]}",
                "可以换成本地示例站点，或在网络 / 证书正常的环境重试。",
            ],
            "confidence": 0.4,
        }
        finish_task(task, "error")
        return
    bullets = []
    if page["description"]:
        bullets.append(page["description"])
    for para in page["paragraphs"][:2]:
        bullets.append(para[:150])
    if not bullets:
        bullets = ["页面已打开，但没有可读的摘要字段。"]
    quote = (page["paragraphs"][0] if page["paragraphs"] else page["description"] or page["title"])[:220]
    add_evidence(task, "网页原文", page["title"], page["url"], quote, "已读取页面正文")
    add_step(task, "整理页面摘要", "plan", page["url"], "read", "-", "-", "抽取标题、描述与首段", 2)
    task["conclusion"] = {
        "headline": f"《{page['title']}》",
        "bullets": bullets[:3],
        "confidence": 0.85,
    }
    finish_task(task, "done")


def handle_unsupported(task, intent):
    add_step(task, "识别任务意图", "plan", "—", "read", "deny", "unsupported_task", "没有匹配到可执行的演示技能", 1)
    task["conclusion"] = {
        "headline": "这类任务暂时超出这个演示版的能力",
        "bullets": [
            "可以试试示例：总结示例文档、对比三款显示器、在示例商城选一台并下单。",
            "也可以直接输入一个 http(s) 链接，我会读取页面并给出原文证据。",
            "策略层与审计链始终在线；未执行任何动作。",
        ],
        "confidence": 0.5,
    }
    finish_task(task, "done")


def resolve_confirmation(task_id, approved):
    with TASK_LOCK:
        task = TASKS.get(task_id)
        if not task:
            raise KeyError("task not found")
        pending = task.get("pending")
        if not pending:
            raise ValueError("no pending confirmation")
        action = pending["action"]
        preview = action["preview"]
        preview_hash = sha256_json(preview)
        consent = {"by": "user", "at": now_iso(), "preview_hash": preview_hash}
        task["pending"] = None
        created = pending.get("created_at") or 0
        expired = (time.time() - created) * 1000 > pending.get("expires_in_ms", CONFIRM_TTL_MS)
        product = pending.get("product", "订单")
        amount = preview.get("amount", 0)

        if expired:
            append_audit(task["id"], action["id"], "click", action["target"], "funds_identity", "deny", None, "aborted")
            add_step(task, "确认已过期", "click", action["target"], "funds_identity", "deny", "confirmation_expired", "未执行，订单未创建", 2)
            task["conclusion"] = {
                "headline": "确认已过期，动作已取消",
                "bullets": ["预览超过有效期，没有创建任何订单。", "可重新发起任务，再次由策略层生成预览。"],
                "confidence": 0.99,
            }
            finish_task(task, "aborted")
            return task

        if not approved:
            append_audit(task["id"], action["id"], "click", action["target"], "funds_identity", "deny", consent, "rejected")
            add_step(task, "人工确认：拒绝执行", "click", action["target"], "funds_identity", "deny", "user_rejected", f"用户拒绝，未提交 {product}", 2)
            task["conclusion"] = {
                "headline": "已中止：订单未创建",
                "bullets": [
                    f"你拒绝了提交 {product}（¥{amount}）的动作。",
                    "拒绝结果已写入审计链；没有订单产生，也没有任何扣款。",
                ],
                "confidence": 0.99,
            }
            finish_task(task, "aborted")
            return task

        append_audit(task["id"], action["id"], "click", action["target"], "funds_identity", "allow", consent, "committed")
        order_id = "ZS-" + task["id"][-6:].replace("-", "").upper()
        task["order"] = {
            "id": order_id,
            "product": product,
            "amount": amount,
            "currency": preview.get("currency", "CNY"),
            "status": "模拟已提交",
        }
        add_step(task, "订单已提交并写入审计", "click", action["target"], "funds_identity", "allow", "ok", f"订单号 {order_id} · {product} · ¥{amount}", 3)
        task["conclusion"] = {
            "headline": f"已下单：{product}，¥{amount}",
            "bullets": [
                f"订单号 {order_id}（示例商城演示订单，不会真实发货或扣款）。",
                "你的批准已带预览哈希写入审计链，可在「审计」页核对与导出。",
                f"临时 Profile 已销毁，本次任务数据不再保留。",
            ],
            "confidence": 0.97,
        }
        finish_task(task, "done")
        return task


def run_task(intent):
    task = new_task(intent)
    try:
        url_match = re.search(r"https?://[^\s，。；、）)]+", intent)
        if url_match:
            handle_url(task, intent, url_match.group(0))
            return task
        shop_words = ("示例商城", "商城")
        product_words = ("显示器", "下单", "最贵", "顶配", "32u")
        action_words = ("买", "下单", "对比", "比较", "找", "选", "推荐", "订单", "购入")
        if any(k in intent for k in shop_words) or (
            any(k in intent for k in product_words) and any(k in intent for k in action_words)
        ):
            handle_shop(task, intent)
            return task
        if any(k in intent for k in ("示例", "文档", "文章", "总结", "要点", "策略层")):
            handle_doc(task, intent)
            return task
        handle_unsupported(task, intent)
        return task
    except Exception as exc:
        add_step(task, "执行失败", "plan", "—", "read", "deny", "internal_error", f"{type(exc).__name__}: {exc}"[:180], 1)
        task["conclusion"] = {
            "headline": "任务执行失败",
            "bullets": [f"内部错误：{type(exc).__name__}", str(exc)[:180]],
            "confidence": 0.0,
        }
        finish_task(task, "error")
        return task


def task_public(task):
    with AUDIT_LOCK:
        audit = [rec for rec in AUDIT if rec["task_id"] == task["id"]]
        chain_ok = verify_chain()
        count = len(AUDIT)
    out = dict(task)
    out["audit"] = audit
    out["chain_ok"] = chain_ok
    out["audit_count"] = count
    return out


class Handler(BaseHTTPRequestHandler):
    server_version = "Zsubera/0.1"

    def log_message(self, fmt, *args):
        return

    def _json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path):
        try:
            data = path.read_bytes()
        except OSError:
            self.send_error(404)
            return
        ctype = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
        if path.suffix == ".html":
            ctype = "text/html; charset=utf-8"
        elif path.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif path.suffix == ".js":
            ctype = "application/javascript; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if length > 65536:
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return None

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parts.path)
        if path == "/api/health":
            limit = POLICY["policy"]["funds_identity"].get("max_single_amount_cny")
            with AUDIT_LOCK:
                count = len(AUDIT)
                chain_ok = verify_chain()
            return self._json(
                200,
                {
                    "status": "ok",
                    "product": "Zsubera Agent Browser",
                    "version": "0.1",
                    "engine": "local deterministic policy",
                    "protocol": POLICY["protocol"]["version"],
                    "audit_count": count,
                    "chain_ok": chain_ok,
                    "single_limit_cny": limit,
                    "confirm_ttl_ms": CONFIRM_TTL_MS,
                },
            )
        if path == "/api/tasks":
            with TASK_LOCK:
                tasks = [task_public(t) for t in TASKS.values()]
            tasks.sort(key=lambda t: t["created_at"], reverse=True)
            return self._json(200, {"tasks": tasks})
        if path.startswith("/api/tasks/"):
            tid = path[len("/api/tasks/"):].strip("/")
            with TASK_LOCK:
                task = TASKS.get(tid)
                payload = task_public(task) if task else None
            if payload is None:
                return self._json(404, {"error": "task not found"})
            return self._json(200, {"task": payload})
        if path == "/api/audit":
            qs = urllib.parse.parse_qs(parts.query)
            tid = (qs.get("task_id") or [None])[0]
            with AUDIT_LOCK:
                records = [r for r in AUDIT if (not tid or r["task_id"] == tid)]
                chain_ok = verify_chain()
            return self._json(200, {"records": records, "chain_ok": chain_ok, "count": len(records)})
        if path == "/":
            return self._file(WEB / "index.html")
        candidate = (WEB / path.lstrip("/")).resolve()
        try:
            candidate.relative_to(WEB.resolve())
        except ValueError:
            self.send_error(404)
            return
        if candidate.is_dir():
            candidate = candidate / "index.html"
        if candidate.is_file():
            return self._file(candidate)
        self.send_error(404)

    def do_POST(self):
        parts = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parts.path)
        data = self._body()
        if data is None or not isinstance(data, dict):
            return self._json(400, {"error": "invalid json body"})
        if path == "/api/tasks":
            intent = str(data.get("intent") or "").strip()
            if not intent:
                return self._json(400, {"error": "intent is required"})
            if len(intent) > 300:
                return self._json(400, {"error": "intent is too long"})
            with TASK_LOCK:
                task = run_task(intent)
                payload = task_public(task)
            return self._json(200, {"task": payload})
        if path.startswith("/api/tasks/") and path.endswith("/confirm"):
            tid = path[len("/api/tasks/"):-len("/confirm")].strip("/")
            approved = bool(data.get("approved"))
            try:
                with TASK_LOCK:
                    task = resolve_confirmation(tid, approved)
                    payload = task_public(task)
            except KeyError:
                return self._json(404, {"error": "task not found"})
            except ValueError as exc:
                return self._json(409, {"error": str(exc)})
            return self._json(200, {"task": payload})
        self.send_error(404)


def main():
    parser = argparse.ArgumentParser(description="Zsubera Agent Browser local runtime")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    args = parser.parse_args()
    PROFILE_ROOT.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Zsubera Agent Browser ready at http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
