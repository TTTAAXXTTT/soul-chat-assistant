"""Read and operate Soul's visible Android controls."""

import json
import re
import time
from hashlib import sha256
from xml.etree import ElementTree

from android_bridge import BridgeError, bounds_center, fail


PACKAGE = "cn.soulapp.android"
SUPPORTED_VERSION = "6.12.0"
INBOX_PAGES = 2
PREFIX = PACKAGE + ":id/"
MAIN = ".component.startup.main.MainActivity"
CHAT = ".component.chat.ConversationActivity"
MATCH = ".component.planet.soulmatch.robot.SoulMatchActivity"
WEB = ".h5.activity.H5Activity"
EDITOR = "et_sendmessage"
EMPTY_DRAFTS = {"", "文明聊天，友善交友~", "文明聊天，友善交友～", "请输入消息", "输入消息"}
BOX = re.compile(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]")
HASH = re.compile(r"[a-f0-9]{64}")
NON_TEXT = re.compile(r"[\[【](?:收藏表情|表情|表情包|图片|照片|语音|视频|动图|文件|位置)[\]】]")
DRAFT_PREVIEW = re.compile(r"^(?:\[草稿\]|【草稿】|草稿\s*[:：]|草稿$)")
EMPTY_UNREAD_BADGE = re.compile(r"0(?:\s*条未读(?:消息)?)?")
AD_RESOURCES = {"ad_label", "adLabel", "ad_badge", "adBadge", "sponsor_label", "promotion_label"}
AD_LABELS = {"广告", "赞助", "推广"}
BLOCKING_IDS = {"dialogContainer", "parentPanel", "adDialog", "advertisementDialog", "tv_no_send_close", "tv_btn_close"}
SYSTEM_DIALOGS = {"com.android.permissioncontroller", "com.google.android.permissioncontroller"}
SYSTEM_OVERLAYS = {"notification_panel", "notificationPanel", "notification_shade", "notification_stack_scroller",
                   "qs_panel", "qs_frame", "quick_settings_container", "volume_dialog"}
CLOSE_LABELS = {"关闭", "取消", "跳过", "暂不", "稍后再说", "我知道了", "以后再说"}
CLOSE_IDS = {"img_close", "iv_close", "btn_close", "ad_close", "adClose", "btn_skip", "tv_skip",
             "tv_btn_close", "tv_no_send_close", "cancel_button"}
VOICE_HINTS = {"转文字", "转为文字", "语音转文字", "正在转文字", "转写中", "正在识别", "转文字失败", "未识别到内容"}
VOICE_MENU_LABELS = {"转发", "收藏", "删除", "多选", "引用", "撤回"}
ENCOUNTER_IDS = {"layout_love_bg", "tv_love_chat", "iv_love_close", "clv_lovebell_content_root", "fl_love_upgrade_root"}
ENCOUNTER_ACTIONS = {"立即私聊", "立即聊天", "开始聊天"}


def digest(*parts):
    return sha256(json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def text(node):
    return node.get("text", "").strip() if node is not None else ""


def rectangle(node):
    match = BOX.fullmatch(node.get("bounds", ""))
    return tuple(map(int, match.groups())) if match else (0, 0, 0, 0)


def bounds_positive(node):
    left, top, right, bottom = rectangle(node)
    return right > left and bottom > top


def visible(node):
    return node.get("package") == PACKAGE and node.get("visible-to-user") != "false" and bounds_positive(node)


def nodes(root, key):
    return [item for item in root.iter("node") if visible(item) and item.get("resource-id") == PREFIX + key]


def one(root, key, optional=False):
    found = nodes(root, key)
    if optional and not found:
        return None
    if len(found) != 1:
        fail("screen_mismatch", "Soul 界面缺少唯一的必要控件：" + key)
    return found[0]


def has_text(root, value):
    return any(visible(node) and text(node) == value for node in root.iter("node"))


def resource(node):
    return node.get("resource-id", "").rsplit("/", 1)[-1]


def encounter_popup(root):
    candidates = [node for node in root.iter("node") if visible(node)
                  and resource(node) not in {"tv_from", "content_text", "message", EDITOR}]
    marker = any(resource(node) in ENCOUNTER_IDS for node in candidates)
    action = [node for node in candidates
              if text(node) in ENCOUNTER_ACTIONS or node.get("content-desc", "").strip() in ENCOUNTER_ACTIONS]
    title = any(text(node) in {"奇遇铃", "同城奇遇"} or
                text(node).startswith(("奇遇铃·", "同城奇遇·")) for node in candidates)
    specific = [node for node in action if resource(node) == "tv_love_chat"]
    button = specific or action
    return marker or (title and bool(action)), button[0] if len(button) == 1 else None


def promoted(row):
    for node in row.iter("node"):
        if not visible(node):
            continue
        name = resource(node)
        if name in AD_RESOURCES or (name in {"tv_from", "tv_ad", "tag"}
                                    and text(node) in AD_LABELS):
            return True
    return False


def assert_unobstructed(root):
    if blocking_nodes(root):
        fail("ui_obstructed", "Soul 操作被弹窗、广告或发送限制遮挡")


def blocking_nodes(root):
    return [node for node in root.iter("node") if visible(node)
            and (resource(node) in BLOCKING_IDS or node.get("class", "").endswith(("Dialog", "PopupWindow")))]


def assert_system_clear(root):
    for node in root.iter("node"):
        if node.get("visible-to-user") == "false" or not bounds_positive(node):
            continue
        package = node.get("package")
        if package in SYSTEM_DIALOGS or package == "com.android.systemui" and resource(node) in SYSTEM_OVERLAYS:
            fail("ui_obstructed", "手机通知栏或权限弹窗遮挡了 Soul")


def system_dialog(app):
    package = app.get("package")
    return (package in SYSTEM_DIALOGS or package == "android"
            and app.get("activity", "").endswith(("ResolverActivity", "ChooserActivity")))


def assert_clear_point(root, target, encounter_window=None):
    x, y = bounds_center(target)
    parents = {child: parent for parent in root.iter() for child in parent if child.tag == "node"}
    background_rows = set()
    if encounter_window is not None:
        dialog_nodes = set(encounter_window.iter("node"))
        background_rows = {row for inbox in nodes(root, "msg_container") for row in nodes(inbox, "item_content_root")
                           if row not in dialog_nodes and nodes(row, "name")}
    branch = target
    while branch is not root:
        parent = parents.get(branch)
        if parent is None:
            fail("ui_obstructed", "Soul 控件没有位于已核对的窗口内")
        children = list(parent)
        for sibling in children[children.index(branch) + 1:]:
            for node in sibling.iter("node"):
                left, top, right, bottom = rectangle(node)
                can_cover = (node.get("clickable") == "true" or resource(node) in BLOCKING_IDS
                             or node.get("class", "").endswith("WebView"))
                if node in background_rows:
                    continue
                if node.get("visible-to-user") != "false" and can_cover and left <= x < right and top <= y < bottom:
                    fail("ui_obstructed", "Soul 目标位置被其他可操作界面遮挡")
        branch = parent


def require_text(value, limit):
    if (not isinstance(value, str) or not value.strip() or len(value) > limit
            or any(ord(char) < 32 for char in value)):
        fail("invalid_request", "Soul 操作参数格式有误")
    return value


def require_hash(value):
    if not isinstance(value, str) or not HASH.fullmatch(value):
        fail("invalid_request", "Soul 会话核对标记无效")
    return value


def list_row(node):
    if promoted(node):
        return None
    title = text(one(node, "name", True))
    if not title:
        return None
    preview = text(one(node, "message", True))
    stamp = text(one(node, "time", True))
    unread = any(not EMPTY_UNREAD_BADGE.fullmatch(text(badge) or badge.get("content-desc", "").strip())
                 for badge in nodes(node, "unread_msg_number"))
    return {"alias": title, "id": digest(title, preview, stamp), "preview": preview[:240],
            "draftPreview": bool(DRAFT_PREVIEW.match(preview)), "time": stamp, "unread": unread}


def voice_transcript(item, bubble, listing, items):
    def usable(node):
        value = text(node)
        return value if value and value.rstrip("…。. ") not in VOICE_HINTS and not NON_TEXT.fullmatch(value) else ""

    inside = [usable(node) for node in nodes(item, "audioContent")]
    inside = [value for value in inside if value]
    if len(inside) == 1:
        return inside[0]
    if inside or bubble is None:
        return ""
    owned = {child for row in items for child in row.iter("node")}
    left, top, right, bottom = rectangle(bubble)
    next_top = min((rectangle(row)[1] for row in items if rectangle(row)[1] > top and row is not item),
                   default=rectangle(listing)[3])
    candidates = []
    for node in nodes(listing, "audioContent"):
        if node in owned:
            continue
        x1, y1, x2, _ = rectangle(node)
        value = usable(node)
        if value and left < x2 and x1 < right and bottom-4 <= y1 < min(next_top,bottom+3*(bottom-top)):
            candidates.append(value)
    return candidates[0] if len(candidates) == 1 else ""


def message_entries(listing):
    left, _, right, _ = rectangle(listing)
    messages = []
    ranks = {}
    items = sorted(nodes(listing, "item_root"), key=lambda node: rectangle(node)[1])
    for item in items:
        avatar = one(item, "chat_avatar", True)
        if avatar is None:
            continue
        x1, _, x2, _ = rectangle(avatar)
        if not (left <= x1 < x2 <= right):
            continue
        center = (left + right) / 2
        avatar_center = (x1 + x2) / 2
        if abs(avatar_center - center) < (right - left) * 0.2:
            continue
        role = "peer" if avatar_center < center else "self"
        exposed = text(one(item, "content_text", True))
        voice = one(item, "voice_bubble", True)
        is_voice = voice is not None or exposed in {"[语音]", "【语音】"}
        body = voice_transcript(item,voice,listing,items) if is_voice else ("" if NON_TEXT.fullmatch(exposed) else exposed)
        stamp = next((text(node) for key in ("message_time", "item_time", "tv_time")
                      for node in nodes(item, key) if text(node)), "")
        media = tuple(key for key in ("voice_bubble", "audioContent", "llExpression", "expandable_text",
                                      "content_image", "content_video") if nodes(item, key))
        old_key = digest(role, exposed, media)
        if is_voice:
            exposed = exposed if exposed in {"[语音]", "【语音】"} and voice is None else ""
            media = tuple(key for key in media if key != "audioContent")
        key = digest(role, exposed, media) if is_voice else old_key
        occurrence = ranks.get(key, 0)
        ranks[key] = occurrence + 1
        event = digest(key, stamp, occurrence)
        messages.append(({"role": role, "body": body[:1500], "event": event, "key": key, "oldKey": old_key,
                          "kind": "voice" if is_voice else "text", "verified": True}, item, voice))
    return messages[-35:]


def bubbles(listing):
    return [message for message, _, _ in message_entries(listing)]


def match_result(root, listing):
    if nodes(root, "pipeidu_new"):
        return True
    cards = nodes(listing, "clCardRoot")
    return (len(cards) == 1 and len(nodes(cards[0], "meAvatar")) == 1
            and len(nodes(cards[0], "otherAvatar")) == 1 and len(nodes(root, "c_ct_aigc_success")) == 1)


class Soul:
    def __init__(self, device, encounters=False):
        self.device = device
        self.encounters = encounters

    def current(self):
        return self.device.app_current()

    def preflight(self):
        info = self.device.adb_device.app_info(PACKAGE)
        if info is None:
            fail("app_version", "所选设备未安装官方 Soul Android 客户端")
        version = getattr(info, "version_name", None)
        if version != SUPPORTED_VERSION:
            fail("app_version", f"手机上的 Soul 是 {version or '未知版本'}，当前适配 {SUPPORTED_VERSION}")
        return version

    def snapshot(self):
        for _ in range(3):
            app = self.current()
            if system_dialog(app) or app.get("package") == "com.android.systemui":
                fail("ui_obstructed", "手机系统窗口遮挡了 Soul")
            if app.get("package") != PACKAGE:
                fail("screen_mismatch", "请将已登录的 Soul 保持在手机前台")
            root = ElementTree.fromstring(self.device.dump_hierarchy(compressed=False))
            if self.current() == app:
                if self.encounters and encounter_popup(root)[0]:
                    fail("encounter_pending", "Soul 出现了奇遇铃邀请")
                if app.get("activity") == WEB:
                    fail("ui_obstructed", "Soul 的网页挡住了聊天界面")
                assert_system_clear(root)
                return app, root
            time.sleep(0.22)
        fail("screen_mismatch", "读取期间 Soul 前台页面持续变化")

    def tap(self, node, app, root=None):
        if not visible(node) or node.get("enabled") != "true" or self.current() != app:
            fail("element_unavailable", "Soul 操作控件当前不可点击")
        if root is not None:
            assert_clear_point(root, node)
        result = self.device.adb_device.shell2(["input", "tap", *map(str, bounds_center(node))], timeout=5)
        if result.returncode != 0:
            fail("element_unavailable", "手机未确认控件点击")

    def tap_encounter(self, button, app, root):
        native_windows = [node for node in nodes(root, "fl_love_upgrade_root") if button in set(node.iter("node"))]
        if (len(native_windows) == 1 and resource(button) in {"tv_love_chat", "iv_love_close"}
                and button.get("clickable") == "true"):
            # Android lists the native window before the inert inbox.
            assert_clear_point(root, button, encounter_window=native_windows[0])
            self.tap(button, app)
        else:
            self.tap(button, app, root)

    def ready(self, check, timeout=4):
        end = time.monotonic() + timeout
        while True:
            app, root = self.snapshot()
            result = check(app, root)
            if result is not None:
                return result
            if time.monotonic() >= end:
                fail("screen_mismatch", "Soul 页面没有出现所需控件")
            time.sleep(0.22)

    def clear_known_popup(self, app, root):
        if self.encounters and encounter_popup(root)[0]:
            fail("encounter_pending", "Soul 出现了奇遇铃邀请")
        if (nodes(root, "tv_up_content") and nodes(root, "fl_update")
                and has_text(root, "升级到最新版本")):
            close = one(root, "img_close", True)
            if close is not None and close.get("clickable") == "true":
                self.tap(close, app, root)
                return True
            fail("ui_obstructed", "Soul 版本更新提示挡住了页面")
        if encounter_popup(root)[0]:
            close = one(root, "iv_love_close", True)
            if close is not None:
                self.tap_encounter(close, app, root)
                return True
        if has_text(root, "已保存至奇遇铃·稍后再聊"):
            button = one(root, "tv_btn", True)
            if text(button) == "我知道了":
                self.tap(button, app, root)
                return True
        notices = nodes(root, "imageTextContainer")
        if len(notices) == 1:
            notice = notices[0]
            if (text(one(notice, "tvCancel", True)) == "查看未成年模式"
                    and text(one(notice, "tvConfirm", True)) == "我知道了"):
                close = one(notice, "leftTopCloseImage", True)
                if close is not None and close.get("clickable") == "true":
                    self.tap(close, app, root)
                    return True
        return False

    def dismiss_overlay(self):
        dismissed = False
        for _ in range(3):
            app = self.current()
            package = app.get("package")
            if system_dialog(app):
                self.device.press("back")
                time.sleep(0.3)
                return not system_dialog(self.current())
            if package not in {PACKAGE, "com.android.systemui"}:
                return False
            root = ElementTree.fromstring(self.device.dump_hierarchy(compressed=False))
            displayed = [node for node in root.iter("node")
                         if node.get("visible-to-user") != "false" and bounds_positive(node)]
            notifications = [node for node in displayed if node.get("package") == "com.android.systemui"
                             and resource(node) in SYSTEM_OVERLAYS - {"volume_dialog"}]
            if notifications:
                result = self.device.adb_device.shell2(["cmd", "statusbar", "collapse"], timeout=5)
                if result.returncode:
                    return False
                time.sleep(0.3)
                _, tree = self.snapshot()
                return not any(node.get("package") == "com.android.systemui" and resource(node) in SYSTEM_OVERLAYS
                               and bounds_positive(node) for node in tree.iter("node"))
            if any(node.get("package") in SYSTEM_DIALOGS or
                   node.get("package") == "com.android.systemui" and resource(node) == "volume_dialog"
                   for node in displayed):
                self.device.press("back")
                time.sleep(0.3)
                _, tree = self.snapshot()
                return True
            if package != PACKAGE:
                return False
            if self.encounters and encounter_popup(root)[0]:
                fail("encounter_pending", "Soul 出现了奇遇铃邀请")
            if app.get("activity") == WEB:
                self.device.press("back")
                time.sleep(0.4)
                return self.current() != app
            if self.clear_known_popup(app, root):
                dismissed = True
                time.sleep(0.35)
                continue
            blockers = blocking_nodes(root)
            inside = {child for blocker in blockers for child in blocker.iter("node")}
            web = any(visible(item) and item.get("class", "").endswith("WebView") for item in displayed)
            candidates = [node for node in displayed if visible(node) and node.get("clickable") == "true"
                          and node.get("enabled") == "true"
                          and (text(node) in CLOSE_LABELS or node.get("content-desc", "").strip() in CLOSE_LABELS
                               or resource(node) in CLOSE_IDS)
                          and (node in inside or web and resource(node) in CLOSE_IDS)]
            if len(candidates) == 1:
                self.tap(candidates[0], app, root)
                time.sleep(0.35)
                _, tree = self.snapshot()
                return not blocking_nodes(tree)
            if blockers:
                # Back dismisses a verified modal without choosing any of its actions.
                self.device.press("back")
                time.sleep(0.35)
                _, tree = self.snapshot()
                return not blocking_nodes(tree)
            if any("inputmethod" in (node.get("package") or "").lower() for node in displayed):
                self.device.press("back")
                return True
            return dismissed
        return dismissed

    def main_page(self, warmup=0):
        end = time.monotonic() + warmup
        for attempt in range(24 if warmup else 4):
            try:
                app, root = self.snapshot()
            except BridgeError as error:
                if error.code != "screen_mismatch" or time.monotonic() >= end:
                    raise
                time.sleep(0.35)
                continue
            if self.clear_known_popup(app, root):
                end = max(end, time.monotonic() + 3)
                time.sleep(0.35)
                continue
            if app.get("activity") == CHAT:
                leave = one(root, "tv_leave", True)
                if text(leave) == "狠心离开" and has_text(root, "没人说话就退出，会话框会消失哦"):
                    self.tap(leave, app, root)
                    time.sleep(0.35)
                    continue
            assert_unobstructed(root)
            if app.get("activity") == MAIN and nodes(root, "main_tab_msg"):
                return app, root
            if (app.get("activity") == MAIN
                    and any(visible(node) and node.get("class", "").endswith("WebView") for node in root.iter("node"))
                    and any(visible(node) and resource(node) in CLOSE_IDS for node in root.iter("node"))):
                fail("ui_obstructed", "Soul 的网页弹窗遮挡了聊天列表")
            if app.get("activity") == MATCH and text(one(root, "titlebar_text_tv", True)) == "灵魂匹配":
                self.tap(one(root, "titlebar_back_ivbtn"), app, root)
            elif app.get("activity") == CHAT:
                if nodes(root, EDITOR):
                    self.device.press("back")
                elif time.monotonic() >= end:
                    break
            elif time.monotonic() >= end or attempt >= 20:
                break
            time.sleep(0.35)
        fail("screen_mismatch", "请回到 Soul 底部的「聊天」或「星球」页面")

    @staticmethod
    def inbox_marker(root):
        marker = one(root, "main_tab_msg_text", True)
        if marker is not None:
            return marker
        tab = one(root, "main_tab_msg", True)
        marker = one(tab, "tvChat", True) if tab is not None else None
        return marker if text(marker) == "聊天" else None

    @staticmethod
    def inbox_list(app, root):
        assert_unobstructed(root)
        tab = Soul.inbox_marker(root)
        if app.get("activity") != MAIN or tab is None or tab.get("selected") != "true":
            return None
        for key in ("recycler_view", "conversation_list"):
            possible = [node for node in nodes(root, key) if nodes(node, "item_content_root")]
            if len(possible) == 1:
                return possible[0]
        pager = one(root, "chatPager", True)
        tabs = [node for node in nodes(root, "tv_tab") if text(node) == "聊天" and node.get("selected") == "true"]
        if pager is not None and tabs:
            for key in ("conversation_list", "recycler_view"):
                inner = nodes(pager, key)
                if len(inner) == 1:
                    return inner[0]
        return None

    def inbox(self, warmup=0):
        app, root = self.main_page(warmup)
        listing = self.inbox_list(app, root)
        if listing is not None:
            return app, root, listing
        next_tap = 0

        def check(app, root):
            nonlocal next_tap
            if self.clear_known_popup(app, root):
                return None
            listing = self.inbox_list(app, root)
            if listing is not None:
                return app, root, listing
            marker = self.inbox_marker(root)
            if (app.get("activity") == MAIN and marker is not None and marker.get("selected") != "true"
                    and time.monotonic() >= next_tap):
                self.tap(one(root, "main_tab_msg"), app, root)
                next_tap = time.monotonic() + 1.3
            return None

        return self.ready(check, 10 if warmup else 5)

    def startup_inbox(self, started):
        for attempt in range(3):
            try:
                return self.inbox(warmup=10 if started else 0)
            except BridgeError as error:
                if error.code != "ui_obstructed" or attempt == 2 or not self.dismiss_overlay():
                    raise

    def scroll(self, listing, forward):
        if listing.get("scrollable") != "true":
            return False
        resource = listing.get("resource-id")
        target = self.device(packageName=PACKAGE, resourceId=resource, scrollable=True)
        if target.count != 1 or self.current().get("activity") != MAIN:
            fail("screen_mismatch", "Soul 聊天列表无法唯一滚动")
        moved = target.scroll.forward(steps=36) if forward else target.scroll.toBeginning(max_swipes=30, steps=24)
        time.sleep(0.28)
        return moved

    def opened_chat(self, alias):
        mismatch = None

        def check(app, root):
            nonlocal mismatch
            try:
                return self.chat_view(app, root, alias, optional=True)
            except BridgeError as error:
                if error.code != "contact_mismatch":
                    raise
                mismatch = error
                return None

        try:
            return self.ready(check)
        except BridgeError as error:
            if mismatch and error.code == "screen_mismatch":
                raise mismatch from error
            raise

    def directory(self, alias=None, fingerprint=None):
        _, _, listing = self.inbox()
        if listing.get("scrollable") == "true":
            self.scroll(listing, False)
            _, _, listing = self.inbox()
        entries = {}
        previous = None
        for page_index in range(INBOX_PAGES):
            page = [(node, entry) for node in nodes(listing, "item_content_root") if (entry := list_row(node))]
            page_key = tuple(entry["id"] for _, entry in page)
            for _, entry in page:
                if alias is not None and entry["alias"] == alias and entry["id"] == fingerprint:
                    current_app, current_root, current_list = self.inbox()
                    same = [row for row in nodes(current_list, "item_content_root")
                            if (current := list_row(row)) and current["alias"] == alias]
                    if len(same) != 1 or list_row(same[0])["id"] != fingerprint:
                        fail("contact_mismatch", "Soul 聊天列表在打开会话前发生变化")
                    self.tap(one(same[0], "name"), current_app, current_root)
                    return self.opened_chat(alias)
                if entry["id"] not in entries:
                    entries[entry["id"]] = entry
                elif page_key.count(entry["id"]) > 1:
                    entries[entry["id"]]["ambiguous"] = True
            if page_index + 1 == INBOX_PAGES or page_key == previous or not self.scroll(listing, True):
                break
            previous = page_key
            _, _, listing = self.inbox()
        if alias is not None:
            fail("contact_mismatch", "Soul 会话或消息预览已经变化")
        return {"items": list(entries.values()), "complete": True}

    def chat_view(self, app, root, expected=None, optional=False):
        if encounter_popup(root)[0]:
            if self.encounters:
                fail("encounter_pending", "Soul 出现了奇遇铃邀请")
            fail("ui_obstructed", "Soul 私聊被奇遇铃弹窗遮挡")
        if app.get("activity") != CHAT or not nodes(root, EDITOR):
            if optional:
                return None
            fail("screen_mismatch", "Soul 没有打开可核对的私聊输入框")
        assert_unobstructed(root)
        header = one(root, "c_ct_chat_title_info")
        title = text(one(header, "tv_title"))
        if not title or expected is not None and title != expected:
            fail("contact_mismatch", "Soul 聊天标题与所选会话不同")
        listing = one(root, "list_conversation")
        history = bubbles(listing)
        editor = one(root, EDITOR)
        raw = editor.get("text", "")
        draft = "" if raw in EMPTY_DRAFTS else raw
        latest = history[-1] if history else {"role": "unknown", "body": "", "event": digest(title, "empty")}
        keys = [item["key"] for item in history]
        visible_keys = list(dict.fromkeys(keys + [item.pop("oldKey") for item in history]))
        return {"title": title, "draft": draft, "pid": app.get("pid"), "history": history, "latest": latest,
                "incoming": [item for item in history[-4:] if item["role"] == "peer"],
                "visibleKeys": visible_keys, "anchors": keys[-3:],
                "guard": digest(title, app.get("pid"), [item["event"] for item in history[-3:]]),
                "matched": match_result(root, listing)}

    def read_chat(self, expected=None):
        return self.chat_view(*self.snapshot(), expected)

    @staticmethod
    def voice_action(root, listing, item, bubble, menu=False):
        candidates = [node for node in root.iter("node") if visible(node) and node.get("enabled") == "true"
                      and text(node) in {"转文字", "转为文字"}]
        inside = set(item.iter("node"))
        local = [node for node in candidates if node in inside]
        if local or not menu:
            return local[0] if len(local) == 1 else None
        in_list = set(listing.iter("node"))
        bx, by = bounds_center(bubble)
        left, top, right, bottom = rectangle(bubble)
        near = [node for node in candidates if node not in in_list
                and abs(bounds_center(node)[1]-by) <= max(230,3*(bottom-top))
                and abs(bounds_center(node)[0]-bx) <= max(400,3*(right-left))]
        return near[0] if len(near) == 1 else None

    def transcribe_voice(self, payload):
        title = require_text(payload.get("title"),160)
        wanted = require_hash(payload.get("event"))
        guard = require_hash(payload.get("guard"))
        app,root = self.snapshot()
        before = self.chat_view(app,root,title)
        if before["guard"] != guard or before["latest"]["role"] != "peer":
            fail("inbound_changed","Soul 会话或最新来信已变化")
        listing = one(root,"list_conversation")
        def locate(container):
            return next((entry for entry in message_entries(container)
                         if entry[0]["event"] == wanted and entry[0]["role"] == "peer"
                         and entry[0]["kind"] == "voice"), None)

        target = locate(listing)
        if target is None:
            fail("voice_pending","无法唯一核对这条语音的位置")
        message,item,voice = target
        if message["body"]:
            return before
        if voice is None:
            fail("voice_pending","等待 Soul 显示这条语音的转文字入口")
        if not any(text(node) in {"正在转文字","转写中","正在识别"} for node in item.iter("node")):
            button = self.voice_action(root,listing,item,voice)
            if button is None:
                if self.current() != app:
                    fail("inbound_changed","打开语音菜单前会话发生变化")
                assert_clear_point(root,voice)
                x,y = bounds_center(voice)
                command = self.device.adb_device.shell2(["input","swipe",str(x),str(y),str(x),str(y),"650"],timeout=5)
                if command.returncode:
                    fail("voice_pending","未能打开这条语音的菜单")

                last_tree = None

                def menu(active, tree):
                    nonlocal last_tree
                    last_tree = tree
                    if active != app:
                        fail("inbound_changed","打开语音菜单时会话发生变化")
                    current_list = one(tree,"list_conversation",True)
                    fresh = locate(current_list) if current_list is not None else None
                    if fresh is None or fresh[2] is None:
                        return None
                    choice = self.voice_action(tree,current_list,fresh[1],fresh[2],menu=True)
                    return (tree,choice) if choice is not None else None

                try:
                    root,button = self.ready(menu,2)
                except BridgeError as error:
                    if error.code != "screen_mismatch":
                        raise
                    if (last_tree is not None and self.current() == app and
                            len({text(node) for node in last_tree.iter("node") if visible(node)
                                 and resource(node) not in {"content_text",EDITOR}} & VOICE_MENU_LABELS) >= 2):
                        self.device.press("back")
                    fail("voice_pending","未找到这条语音的转文字选项")
            self.tap(button,app,root)
        deadline = time.monotonic()+12
        last = ""
        stable_since = 0
        while time.monotonic() < deadline:
            latest = self.read_chat(title)
            if latest["guard"] != before["guard"]:
                fail("inbound_changed","转写期间收到新消息，重新核对最新来信")
            converted = next((row["body"] for row in latest["history"] if row["event"] == wanted), "")
            if converted and converted == last and time.monotonic()-stable_since >= 1:
                return latest
            if converted != last:
                last = converted
                stable_since = time.monotonic()
            time.sleep(.3)
        fail("voice_pending","Soul 语音还没有可核对的转写文字")

    def return_to_inbox(self, payload):
        changed = False
        title = payload.get("leaveTitle")
        last_event = payload.get("leaveLatestEvent")
        app = self.current()
        if title and app.get("activity") == CHAT:
            view = self.read_chat(title)
            latest = view["latest"]
            changed = bool(last_event and latest["role"] == "peer" and latest["verified"]
                           and latest["event"] != last_event)
        self.inbox()
        return changed

    @staticmethod
    def receipt_view(after, before, draft):
        if after["draft"] or after["pid"] != before["pid"]:
            return None
        known = {item["event"] for item in before["history"]}
        for item in reversed(after["history"]):
            if item["role"] == "self" and item["body"] == draft and item["event"] not in known:
                return {**after, "receipt": item}
        return None

    def find_sent_receipt(self, title, before, draft, reopen_inbox=True):
        deadline = time.monotonic() + 6
        clear_attempts = 0
        while time.monotonic() < deadline:
            app = self.current()
            if app.get("package") == PACKAGE and app.get("activity") == MAIN:
                if not reopen_inbox:
                    return None
                # Soul can return to the inbox immediately after a real send.
                rows = [row for row in self.directory()["items"] if row["alias"] == title]
                if len(rows) != 1 or rows[0].get("ambiguous"):
                    return None
                reopened = self.directory(title, rows[0]["id"])
                return self.receipt_view(reopened, before, draft)
            try:
                after = self.read_chat(title)
            except BridgeError as error:
                if error.code not in {"screen_mismatch", "ui_obstructed"}:
                    raise
                if error.code == "ui_obstructed" and clear_attempts < 2:
                    clear_attempts += 1
                    try:
                        self.dismiss_overlay()
                    except BridgeError:
                        pass
            else:
                if receipt := self.receipt_view(after, before, draft):
                    return receipt
            time.sleep(0.3)
        return None

    def send(self, action, payload):
        title = require_text(payload.get("title"), 160)
        guard = require_hash(payload.get("guard"))
        draft = require_text(payload.get("draft"), 500)
        before = self.read_chat(title)
        if before["guard"] != guard or action == "send" and before["latest"]["role"] != "peer":
            fail("inbound_changed", "Soul 会话或最新消息已变化，请重新读取")
        standalone = action == "matchGreet" and payload.get("standalone") is True
        already_chatted = (any(row["role"] == "self" for row in before["history"])
                           if standalone else bool(before["history"]))
        if (action == "matchGreet" and (not before["matched"] or already_chatted)
                or action == "encounterGreet" and before["latest"]["role"] == "peer"):
            fail("inbound_changed", "匹配私聊已有消息，已切回回复流程")
        expected = payload.get("expectedDraftHash")
        if expected is not None:
            require_hash(expected)
            if sha256(before["draft"].encode()).hexdigest() != expected:
                fail("draft_changed", "Soul 草稿已变化，请重新核对")
        elif before["draft"]:
            fail("draft_present", "Soul 输入框已有草稿")
        editor = self.device(packageName=PACKAGE, resourceId=PREFIX + EDITOR, className="android.widget.EditText")
        if editor.count != 1 or self.current().get("activity") != CHAT:
            fail("draft_unverified", "Soul 输入框无法唯一定位")
        try:
            editor.set_text(draft, timeout=2)
            time.sleep(0.25)
            app, root = self.snapshot()
            filled = self.chat_view(app, root, title)
            if filled["guard"] != guard:
                fail("inbound_changed", "填写草稿期间 Soul 会话已变化")
            if filled["draft"] != draft:
                fail("draft_unverified", "Soul 输入框没有回读相同的草稿")
            submit = one(root, "btn_send", True)
            if submit is None or submit.get("clickable") != "true" or submit.get("enabled") != "true":
                fail("send_control_missing", "未找到可用的 Soul 发送按钮")
            assert_clear_point(root, submit)
        except Exception:
            try:
                view = self.read_chat(title)
                if view["pid"] == before["pid"] and view["draft"] == draft and draft != before["draft"]:
                    editor.set_text(before["draft"], timeout=2)
            except Exception:
                pass
            raise
        try:
            self.tap(submit, app)
            if receipt := self.find_sent_receipt(title, before, draft, not standalone):
                return receipt
        except BridgeError as error:
            if error.code == "encounter_pending":
                raise BridgeError(error.code, "上一条发送结果待核对，手机出现了奇遇铃", uncertain=True) from error
        except Exception:
            pass
        raise BridgeError("send_uncertain", "Soul 已尝试发送，实际结果待核对", uncertain=True)

    def encounter_accept(self):
        def offer(app,root):
            shown,button = encounter_popup(root)
            return (app,root,shown,button) if not shown or button is not None else None

        try:
            app,root,shown,button = self.ready(offer,2)
        except BridgeError as error:
            if error.code != "screen_mismatch":
                raise
            return {"state":"waiting"}
        if not shown:
            return {"state": "gone"}
        header = one(root, "c_ct_chat_title_info", True)
        previous = text(one(header, "tv_title", True)) if header is not None else ""
        self.tap_encounter(button, app, root)

        def check(active, tree):
            if encounter_popup(tree)[0] or active.get("activity") != CHAT:
                return None
            view = self.chat_view(active, tree, optional=True)
            if view is None or (previous and previous == view["title"]):
                return None
            return {**view, "encounter": True}

        return {"state": "accepted", "view": self.ready(check, 8)}

    def match_start(self, ignore_unread=False):
        self.main_page()
        next_tap = 0

        def control(app, root):
            nonlocal next_tap
            if self.clear_known_popup(app, root):
                return None
            assert_unobstructed(root)
            if app.get("activity") != MAIN:
                return None
            tab = one(root, "main_tab_planet", True)
            planet = one(tab, "tvPlanet", True) if tab is not None else None
            active = text(planet) == "星球" and planet.get("selected") == "true"
            legacy = bool(nodes(root, "planetViewLl"))
            if not active and not legacy:
                if tab is not None and time.monotonic() >= next_tap:
                    self.tap(tab, app, root)
                    next_tap = time.monotonic() + 1.3
                return None
            if active:
                card = one(root, "soulMatchCard", True)
                if (card is not None and card.get("clickable") == "true"
                        and text(one(card, "title", True)) == "灵魂匹配" and not promoted(card)):
                    return app, root, card
            if legacy:
                for card in nodes(root, "ratioContainer"):
                    if not any(text(name) == "灵魂匹配" for name in nodes(card, "main_title")):
                        continue
                    start = one(card, "tv_button_left_bottom", True)
                    if text(start) == "开始匹配" and not promoted(card):
                        return app, root, start
            return None
        try:
            app, root, button = self.ready(control, 9)
        except BridgeError as error:
            if error.code == "screen_mismatch":
                fail("match_unavailable", "Soul 当前没有可用的文字「开始匹配」入口")
            raise
        self.tap(button, app, root)
        return {"state": "waiting", "unreadBefore": None if ignore_unread else self.unread_badge(root)}

    @staticmethod
    def unread_badge(root):
        badges = nodes(root, "main_tab_msg_red_dot")
        return digest([(text(node), node.get("content-desc", "")) for node in badges]) if badges else None

    def match_status(self, unread_before=None, ignore_unread=False):
        app, root = self.snapshot()
        if self.clear_known_popup(app, root):
            return {"state": "waiting"}
        if app.get("activity") == CHAT:
            view = self.chat_view(app, root, optional=True)
            if view and view["matched"]:
                return {"state": "matched", "view": view}
            return {"state": "opening"}
        for label in ("匹配失败", "今日匹配次数已用完", "今日次数已用完", "匹配次数已用完"):
            if has_text(root, label):
                return {"state": "unavailable", "notice": label}
        assert_unobstructed(root)
        badge = None if ignore_unread else self.unread_badge(root)
        if badge and badge != unread_before:
            return {"state": "inbox"}
        return {"state": "waiting"}


def operate_soul(payload, connect):
    serial = payload.get("device")
    if not isinstance(serial, str) or not re.fullmatch(r"(?!emulator-)[A-Za-z0-9._-]{1,120}", serial):
        fail("invalid_device", "请选择已授权的实体安卓设备")
    action = payload.get("action")
    bridge = Soul(connect(serial), encounters=payload.get("encounters") is True and action != "encounterAccept")
    if action == "encounterAccept":
        return bridge.encounter_accept()
    if action == "transcribeVoice":
        return bridge.transcribe_voice(payload)
    if action == "clearOverlay":
        return {"cleared": bridge.dismiss_overlay()}
    if action in ("preflight", "prepare", "restart"):
        version = bridge.preflight()
        if action == "preflight":
            return {"version": version}
        if action == "restart":
            bridge.device.app_stop(PACKAGE)
        start = action == "restart" or bridge.current().get("package") != PACKAGE
        if start:
            bridge.device.app_start(PACKAGE, wait=True)
        if payload.get("tab") != "planet":
            bridge.startup_inbox(start)
        else:
            bridge.main_page(10 if start else 0)
        return {"version": version}
    if action in ("directory", "watchDirectory", "history", "openWatched"):
        if action == "directory":
            bridge.preflight()
        changed = bridge.return_to_inbox(payload)
        if action in ("directory", "watchDirectory"):
            return {**bridge.directory(), "changed": changed}
        alias = require_text(payload.get("alias"), 160)
        result = bridge.directory(alias, require_hash(payload.get("fingerprint")))
        return result
    if action in ("read", "recheckPreview", "sentPreview"):
        result = bridge.read_chat(require_text(payload.get("title"), 160))
        if action != "read" and result["guard"] != payload.get("guard"):
            fail("inbound_changed", "Soul 消息预览已变化")
        return result
    if action in ("send", "historySend", "matchGreet", "encounterGreet"):
        return bridge.send(action, payload)
    if action == "matchStart":
        return bridge.match_start(payload.get("ignoreUnread") is True)
    if action == "matchStatus":
        return bridge.match_status(payload.get("unreadBefore"), payload.get("ignoreUnread") is True)
    fail("invalid_request", "Soul 操作请求无效")
