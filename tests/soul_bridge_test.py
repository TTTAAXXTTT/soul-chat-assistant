import hashlib
import sys
import unittest
from pathlib import Path
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "mobile"))

from android_bridge import BridgeError
from soul_bridge import CHAT, MAIN, MATCH, WEB, PACKAGE, PREFIX, Soul, assert_clear_point, encounter_popup, list_row, nodes, operate_soul


def node(parent, name, value="", bounds="[0,0][1080,2296]", **attributes):
    return ElementTree.SubElement(parent, "node", {
        "resource-id": PREFIX + name, "text": value, "package": PACKAGE,
        "bounds": bounds, "enabled": "true", **attributes,
    })


class TestPhone(Soul):
    def __init__(self):
        super().__init__(self)
        self.draft = ""
        self.messages = []
        self.clicks = 0
        self.fills = 0
        self.title = "测试匹配对象"

    def current(self):
        return {"package": PACKAGE, "activity": CHAT, "pid": 101}

    def snapshot(self):
        root = ElementTree.Element("hierarchy")
        header = node(root, "c_ct_chat_title_info")
        node(header, "tv_title", self.title)
        listing = node(root, "list_conversation", bounds="[0,204][1080,2204]")
        node(listing, "pipeidu_new", "匹配度")
        for index, (role, body) in enumerate(self.messages):
            y = 700 + index * 120
            row = node(listing, "item_root", bounds=f"[0,{y}][1080,{y + 120}]")
            left = 12 if role == "peer" else 942
            node(row, "chat_avatar", bounds=f"[{left},{y}][{left+120},{y+120}]")
            if body is not None:
                node(row, "content_text", body)
        node(root, "et_sendmessage", self.draft or "文明聊天，友善交友~", **{"class": "android.widget.EditText"})
        if self.draft:
            node(root, "btn_send", "发送", clickable="true")
        return self.current(), root

    def __call__(self, **selector):
        if selector["resourceId"] != PREFIX + "et_sendmessage":
            raise AssertionError(selector)
        return self

    count = 1

    def set_text(self, value, timeout):
        self.fills += 1
        self.draft = value

    def tap(self, target, app):
        if target.get("resource-id") != PREFIX + "btn_send" or app != self.current():
            raise AssertionError("Unexpected click")
        self.clicks += 1
        self.messages.append(("self", self.draft))
        self.draft = ""


class SoulBridgeTests(unittest.TestCase):
    def setUp(self):
        self.phone = TestPhone()

    def params(self, view, draft="你好呀，很高兴遇见你"):
        return {"title": view["title"], "guard": view["guard"], "draft": draft}

    def test_matching_greeting_uses_the_new_outgoing_bubble_as_receipt(self):
        view = self.phone.read_chat()
        self.assertEqual(view["latest"]["role"], "unknown")
        after = self.phone.send("matchGreet", self.params(view))
        self.assertEqual(self.phone.clicks, 1)
        self.assertEqual(after["latest"]["role"], "self")
        self.assertEqual(after["latest"]["body"], "你好呀，很高兴遇见你")
        self.assertEqual(after["draft"], "")
        with self.assertRaises(BridgeError) as caught:
            self.phone.send("matchGreet", self.params(after))
        self.assertEqual(caught.exception.code, "inbound_changed")
        self.assertEqual(self.phone.clicks, 1)

    def test_new_peer_bubble_cancels_the_greeting_before_typing(self):
        view = self.phone.read_chat()
        self.phone.messages.append(("peer", None))
        with self.assertRaises(BridgeError) as caught:
            self.phone.send("matchGreet", self.params(view))
        self.assertEqual(caught.exception.code, "inbound_changed")
        self.assertEqual(self.phone.fills, 0)
        last = self.phone.read_chat()["latest"]
        self.assertEqual((last["role"], last["body"], last["verified"]), ("peer", "", True))

    def test_standalone_match_greets_a_verified_peer_first_message_once(self):
        self.phone.messages.append(("peer", "你好"))
        before = self.phone.read_chat()
        payload = {**self.params(before), "standalone": True}
        after = self.phone.send("matchGreet", payload)
        self.assertEqual(after["latest"]["body"], payload["draft"])
        with self.assertRaises(BridgeError) as caught:
            self.phone.send("matchGreet", {**payload, "guard": after["guard"]})
        self.assertEqual(caught.exception.code, "inbound_changed")
        self.assertEqual(self.phone.clicks, 1)

    def test_reply_replaces_the_same_draft_after_verifying_its_hash(self):
        self.phone.messages.append(("peer", "刚从木桥那边回来。"))
        self.phone.draft = "旧草稿"
        view = self.phone.read_chat()
        payload = self.params(view, "那边的白鹭还在吗？")
        payload["expectedDraftHash"] = hashlib.sha256("旧草稿".encode()).hexdigest()
        self.phone.draft = "刚修改的草稿"
        with self.assertRaises(BridgeError) as caught:
            self.phone.send("send", payload)
        self.assertEqual(caught.exception.code, "draft_changed")
        self.assertEqual(self.phone.fills, 0)
        self.phone.draft = "旧草稿"
        after = self.phone.send("send", payload)
        self.assertEqual(after["latest"]["body"], "那边的白鹭还在吗？")
        self.assertEqual(self.phone.clicks, 1)

    def test_new_incoming_during_fill_restores_the_old_draft_and_does_not_click(self):
        self.phone.messages.append(("peer", "第一条来信"))
        self.phone.draft = "原草稿"
        before=self.phone.read_chat()
        actual_set = self.phone.set_text

        def new_message(value, timeout):
            actual_set(value, timeout)
            if value != "原草稿":
                self.phone.messages.append(("peer", "刚刚又发了一条"))

        self.phone.set_text = new_message
        payload = self.params(before, "正在生成的旧回复")
        payload["expectedDraftHash"] = hashlib.sha256("原草稿".encode()).hexdigest()
        with self.assertRaises(BridgeError) as caught:
            self.phone.send("send", payload)
        self.assertEqual(caught.exception.code, "inbound_changed")
        self.assertEqual(self.phone.clicks, 0)
        self.assertEqual(self.phone.draft, "原草稿")

    def test_background_is_ignored_but_an_overlapping_action_blocks_the_click(self):
        root = ElementTree.Element("hierarchy")
        list_branch = node(root, "conversation_list")
        entry = node(list_branch, "name", "昵称", bounds="[10,50][230,100]")
        node(root, "background", bounds="[0,0][500,500]")
        assert_clear_point(root, entry)
        node(root, "adAction", bounds="[0,0][500,500]", clickable="true")
        with self.assertRaises(BridgeError) as caught:
            assert_clear_point(root, entry)
        self.assertEqual(caught.exception.code, "ui_obstructed")

    def test_an_ad_row_is_excluded_but_a_message_talking_about_an_ad_is_normal(self):
        root = ElementTree.Element("hierarchy")
        personal = node(root, "item_content_root")
        node(personal, "name", "昵称")
        node(personal, "message", "我刚看到一个广告")
        self.assertEqual(list_row(personal)["preview"], "我刚看到一个广告")
        node(personal, "ad_badge", "广告")
        self.assertIsNone(list_row(personal))

    def test_inbox_distinguishes_a_draft_preview_from_a_message_talking_about_drafts(self):
        root = ElementTree.Element("hierarchy")
        row = node(root,"item_content_root")
        node(row,"name","会话")
        preview = node(row,"message","草稿写得怎么样了")
        self.assertFalse(list_row(row)["draftPreview"])
        preview.set("text","[草稿]还没发送")
        self.assertTrue(list_row(row)["draftPreview"])
        unread = node(row,"unread_msg_number","0")
        self.assertFalse(list_row(row)["unread"])
        unread.set("text","2")
        self.assertTrue(list_row(row)["unread"])

    def test_fetches_the_inbox_from_the_new_bottom_tab_and_can_return_from_the_match_page(self):
        class TabPhone(TestPhone):
            activity = MATCH
            selected = False

            def __init__(self):
                super().__init__()
                self.taps = []

            def current(self):
                return {**super().current(), "activity": self.activity}

            def snapshot(self):
                root = ElementTree.Element("hierarchy")
                if self.activity == MATCH:
                    node(root, "titlebar_text_tv", "灵魂匹配")
                    node(root, "titlebar_back_ivbtn", clickable="true")
                else:
                    button = node(root, "main_tab_msg", clickable="true")
                    node(button, "tvChat", "聊天", selected="true" if self.selected else "false")
                    node(root, "tvChat", "聊天", selected="false", clickable="true")
                    if self.selected:
                        pager = node(root, "chatPager")
                        node(pager, "tv_tab", "聊天", selected="true")
                        node(pager, "recycler_view")
                return self.current(), root

            def tap(self, target, app, root=None):
                control = target.get("resource-id")
                self.taps.append(control)
                if control == PREFIX + "titlebar_back_ivbtn":
                    self.activity = MAIN
                elif control == PREFIX + "main_tab_msg":
                    self.selected = True

        phone = TabPhone()
        _, _, listing = phone.inbox()
        self.assertEqual(listing.get("resource-id"), PREFIX + "recycler_view")
        self.assertEqual(phone.taps, [PREFIX + "titlebar_back_ivbtn", PREFIX + "main_tab_msg"])

    def test_starts_only_the_text_match_card_on_the_new_planet_page(self):
        class PlanetPhone(TestPhone):
            opened = False
            started = False

            def current(self):
                return {**super().current(), "activity": MAIN}

            def snapshot(self):
                root = ElementTree.Element("hierarchy")
                node(root, "main_tab_msg")
                tab = node(root, "main_tab_planet", clickable="true")
                node(tab, "tvPlanet", "星球", selected="true" if self.opened else "false")
                if self.opened:
                    for key, label in (("voiceMatchCard", "语音匹配"), ("videoMatchCard", "视频匹配"),
                                       ("soulMatchCard", "灵魂匹配")):
                        node(node(root, key, clickable="true"), "title", label)
                return self.current(), root

            def tap(self, target, app, root=None):
                control = target.get("resource-id")
                if control == PREFIX + "main_tab_planet":
                    self.opened = True
                elif control == PREFIX + "soulMatchCard":
                    self.started = True
                else:
                    raise AssertionError(control)

        phone = PlanetPhone()
        self.assertEqual(phone.match_start()["state"], "waiting")
        self.assertTrue(phone.started)

    def test_the_new_matching_result_requires_both_the_success_panel_and_match_card(self):
        class ResultPhone(TestPhone):
            paired = False

            def snapshot(self):
                app, root = super().snapshot()
                listing = nodes(root, "list_conversation")[0]
                listing.remove(nodes(listing, "pipeidu_new")[0])
                node(root, "c_ct_aigc_success")
                if self.paired:
                    card = node(listing, "clCardRoot")
                    node(card, "meAvatar")
                    node(card, "otherAvatar")
                return app, root

        phone = ResultPhone()
        self.assertEqual(phone.match_status(), {"state": "opening"})
        phone.paired = True
        result = phone.match_status()
        self.assertEqual(result["state"], "matched")
        self.assertTrue(result["view"]["matched"])
        self.assertEqual(result["view"]["history"], [])

    def test_leaving_a_chat_only_queues_a_different_incoming_message(self):
        self.phone.inbox = lambda: None
        self.phone.messages.append(("peer", "之前已经读到的来信"))
        last = self.phone.read_chat()
        self.phone.messages.insert(0,("self","重新显示出来的更早消息"))
        rescanned = self.phone.read_chat()
        self.assertNotEqual(last["guard"],rescanned["guard"])
        payload = {"leaveTitle":last["title"],"leaveLatestEvent":last["latest"]["event"]}
        self.assertFalse(self.phone.return_to_inbox(payload))
        self.phone.messages.append(("peer", "刚刚收到的来信"))
        self.assertTrue(self.phone.return_to_inbox(payload))

    def test_sticker_placeholder_keeps_its_direction_and_event_without_claiming_text(self):
        self.phone.messages.extend([("peer", "前一条可读来信"), ("peer", "[收藏表情]")])
        result = self.phone.read_chat()
        self.assertEqual(result["latest"]["role"], "peer")
        self.assertEqual(result["latest"]["body"], "")
        self.assertTrue(result["latest"]["verified"])
        self.assertNotEqual(result["history"][0]["event"], result["latest"]["event"])
        self.assertEqual(result["history"][0]["body"], "前一条可读来信")

    def test_voice_transcript_stays_with_its_bubble_and_keeps_the_same_event_guard(self):
        class VoicePhone(TestPhone):
            translated = False

            def snapshot(self):
                app, root = super().snapshot()
                listing = root.find(".//node[@resource-id='" + PREFIX + "list_conversation']")
                earlier, current = listing.findall("node[@resource-id='" + PREFIX + "item_root']")
                node(earlier, "audioContent", "别的气泡里的文字")
                node(earlier, "转写按钮", "转文字", bounds="[190,725][420,798]")
                voice = node(current, "voice_bubble", bounds="[150,822][420,875]")
                if self.translated:
                    node(current, "audioContent", "我用胶片相机拍的。")
                else:
                    node(voice, "turn", "转文字", bounds="[190,830][360,873]")
                return app, root

            def tap(self, target, app, root=None):
                self.asserted_action = target.get("resource-id")
                self.translated = True

        phone = VoicePhone()
        phone.messages = [("self", "照片怎么拍的？"), ("peer", None)]
        before = phone.read_chat()
        self.assertEqual(before["latest"]["kind"], "voice")
        self.assertEqual(before["latest"]["body"], "")
        params = {**self.params(before), "event": before["latest"]["event"]}
        with self.assertRaises(BridgeError) as caught:
            phone.transcribe_voice({**params, "event": before["history"][0]["event"]})
        self.assertEqual(caught.exception.code, "voice_pending")
        self.assertFalse(phone.translated)
        after = phone.transcribe_voice(params)
        self.assertEqual(phone.asserted_action, PREFIX + "turn")
        self.assertEqual(after["latest"]["body"], "我用胶片相机拍的。")
        self.assertEqual(after["latest"]["event"], before["latest"]["event"])
        self.assertEqual(after["guard"], before["guard"])

    def test_encounter_overlay_is_classified_before_the_generic_dialog_even_without_outer_id(self):
        app, root = self.phone.snapshot()
        node(root, "tv_from", "奇遇铃")
        node(root, "content_text", "立即私聊")
        self.assertEqual(encounter_popup(root), (False, None))
        dialog = node(root, "dialogContainer")
        node(dialog, "title", "奇遇铃")
        button = node(dialog, "tv_love_chat", "立即私聊", clickable="true")
        self.assertEqual(encounter_popup(root), (True, button))
        self.phone.encounters = True
        self.phone.dump_hierarchy = lambda **kwargs: ElementTree.tostring(root, encoding="unicode")
        for check in (lambda: Soul.snapshot(self.phone), lambda: self.phone.chat_view(app, root),
                      lambda: self.phone.clear_known_popup(app, root)):
            with self.assertRaises(BridgeError) as caught:
                check()
            self.assertEqual(caught.exception.code, "encounter_pending")

    def test_the_verified_update_popup_uses_only_its_dismiss_button(self):
        root = ElementTree.Element("hierarchy")
        node(root, "", "升级到最新版本")
        node(root, "tv_up_content", "有新版本了！")
        node(root, "fl_update", "立即升级", clickable="true")
        close = node(root, "img_close", clickable="true")
        actions = []
        self.phone.tap = lambda target, app, tree: actions.append((target,app,tree))
        app = self.phone.current()
        self.assertTrue(self.phone.clear_known_popup(app,root))
        self.assertEqual(actions, [(close,app,root)])

    def test_encounter_accept_only_taps_chat_and_verifies_the_opened_conversation(self):
        class EncounterPhone(TestPhone):
            def __init__(self):
                super().__init__()
                self.opened = False
                self.tapped = []

            def current(self):
                return {**super().current(),"activity":CHAT if self.opened else MAIN}

            def snapshot(self):
                if self.opened:
                    return super().snapshot()
                root = ElementTree.Element("hierarchy")
                dialog = node(root,"layout_love_bg")
                node(dialog,"iv_love_close",clickable="true")
                node(dialog,"tv_love_chat","立即私聊",clickable="true")
                return self.current(),root

            def tap(self, target, app, root):
                self.tapped.append(target.get("resource-id"))
                self.opened = True

        phone=EncounterPhone()
        app,root=phone.snapshot()
        phone.encounters=True
        with self.assertRaises(BridgeError) as caught:
            phone.clear_known_popup(app,root)
        self.assertEqual(caught.exception.code,"encounter_pending")
        self.assertEqual(phone.tapped,[])
        result=phone.encounter_accept()
        self.assertEqual(result["view"]["title"],phone.title)
        self.assertTrue(result["view"]["encounter"])
        self.assertEqual(phone.tapped,[PREFIX+"tv_love_chat"])

    def test_love_upgrade_dialog_can_be_tapped_over_inbox_but_still_respects_an_actual_overlay(self):
        class LoveUpgradePhone(TestPhone):
            opened = False
            covered = False

            def current(self):
                return {**super().current(), "activity": CHAT if self.opened else MAIN}

            def snapshot(self):
                if self.opened:
                    return super().snapshot()
                root = ElementTree.Element("hierarchy")
                window = node(root, "fl_love_upgrade_root", bounds="[0,0][1080,957]")
                card = node(window, "clv_lovebell_content_root", bounds="[35,80][1045,957]")
                node(card, "tv_love_chat", "立即私聊", bounds="[141,770][939,858]", clickable="true")
                node(card, "iv_love_close", bounds="[485,860][595,950]", clickable="true")
                inbox = node(node(root, "msg_container"), "recycler_view")
                row = node(inbox, "item_content_root", bounds="[0,794][1080,962]", clickable="true")
                node(row, "name", "背景会话")
                if self.covered:
                    node(root, "dialogContainer", bounds="[0,790][1080,950]")
                return self.current(), root

            def tap(self, target, app, root=None):
                control = target.get("resource-id")
                if control == PREFIX + "iv_love_close":
                    self.closed = True
                elif control == PREFIX + "tv_love_chat":
                    self.opened = True
                else:
                    raise AssertionError("Unexpected button")

        phone = LoveUpgradePhone()
        phone.covered = True
        with self.assertRaises(BridgeError) as caught:
            phone.encounter_accept()
        self.assertEqual(caught.exception.code, "ui_obstructed")
        self.assertFalse(phone.opened)
        phone.covered = False
        self.assertTrue(phone.clear_known_popup(*phone.snapshot()))
        self.assertTrue(phone.closed)
        self.assertFalse(phone.opened)
        self.assertEqual(phone.encounter_accept()["state"], "accepted")
        self.assertTrue(phone.opened)

    def test_the_minor_mode_information_sheet_only_uses_its_close_button(self):
        app, root = self.phone.snapshot()
        sheet = node(root, "imageTextContainer")
        node(sheet, "tvCancel", "查看未成年模式", bounds="[35,2116][518,2204]", clickable="true")
        node(sheet, "tvConfirm", "我知道了", bounds="[562,2116][1045,2204]", clickable="true")
        close = node(sheet, "leftTopCloseImage", bounds="[22,1234][88,1300]", clickable="true")
        actions = []
        self.phone.tap = lambda target, app, tree: actions.append(target)
        self.assertTrue(self.phone.clear_known_popup(app, root))
        self.assertEqual(actions, [close])

    def test_ad_recovery_clicks_the_close_control_without_opening_the_promotion(self):
        class AdPhone(Soul):
            def __init__(self):
                super().__init__(self)
                self.ad = True
                self.taps = []

            def current(self):
                return {"package":PACKAGE,"activity":MAIN}

            def dump_hierarchy(self, compressed):
                root = ElementTree.Element("hierarchy")
                if self.ad:
                    dialog=node(root,"adDialog")
                    node(dialog,"payNow","立即购买",bounds="[600,900][850,970]",clickable="true")
                    node(dialog,"btn_close","关闭",bounds="[880,200][950,250]",clickable="true")
                else:
                    node(root,"main_tab_msg")
                return ElementTree.tostring(root)

            def tap(self, target, app, root):
                self.taps.append(target.get("resource-id"))
                self.ad = False

        phone = AdPhone()
        self.assertTrue(phone.dismiss_overlay())
        self.assertEqual(phone.taps,[PREFIX+"btn_close"])

    def test_after_a_send_returns_to_the_inbox_the_receipt_is_reopened_without_a_second_click(self):
        class BackToInbox(TestPhone):
            def __init__(self):
                super().__init__()
                self.activity = CHAT
                self.reopened = 0

            def current(self):
                return {**super().current(), "activity": self.activity}

            def tap(self, target, app):
                super().tap(target, app)
                self.activity = MAIN

            def directory(self, alias=None, fingerprint=None):
                if alias is None:
                    return {"items": [{"alias": self.title, "id": "first-two-pages"}], "complete": True}
                if alias != self.title or fingerprint != "first-two-pages":
                    raise AssertionError("reopening the wrong conversation")
                self.reopened += 1
                self.activity = CHAT
                return self.read_chat(alias)

        phone = BackToInbox()
        phone.messages.append(("peer", "[收藏表情]"))
        before = phone.read_chat()
        result = phone.send("send", self.params(before))
        self.assertEqual(result["receipt"]["body"], "你好呀，很高兴遇见你")
        self.assertEqual(phone.clicks, 1)
        self.assertEqual(phone.reopened, 1)

    def test_receipt_is_found_before_a_new_concurrent_peer_message(self):
        self.phone.messages.append(("peer", "第一条来信"))
        before = self.phone.read_chat()
        self.phone.messages.extend([("self", "后面的回复"), ("peer", "立刻又来了一条")])
        after = self.phone.receipt_view(self.phone.read_chat(), before, "后面的回复")
        self.assertEqual(after["receipt"]["role"], "self")
        self.assertEqual(after["latest"]["role"], "peer")

    def test_inbox_reads_and_searches_only_the_first_two_pages(self):
        class ListPhone(Soul):
            def __init__(self):
                super().__init__(None)
                self.page = 2
                self.reads = []
                self.taps = 0

            def inbox(self):
                root = ElementTree.Element("hierarchy")
                listing = node(root, "recycler_view", scrollable="true")
                row = node(listing, "item_content_root")
                node(row, "name", ["甲", "乙", "丙"][self.page])
                self.reads.append(self.page)
                return {"activity": MAIN}, root, listing

            def scroll(self, _listing, forward):
                self.page = self.page + 1 if forward else 0
                return True

            def tap(self, _node, _app, _root=None):
                self.taps += 1

        phone = ListPhone()
        record = phone.directory()
        self.assertEqual([row["alias"] for row in record["items"]], ["甲", "乙"])
        self.assertTrue(record["complete"])
        self.assertEqual(phone.page, 1)
        with self.assertRaises(BridgeError) as caught:
            phone.directory("丙", "a"*64)
        self.assertEqual(caught.exception.code, "contact_mismatch")
        self.assertEqual(phone.taps, 0)

    def test_explicit_restart_stops_and_launches_only_soul(self):
        class Device:
            def __init__(self):
                self.calls = []

            def app_info(self, package):
                self.calls.append(("version", package))
                return type("Info", (), {"version_name": "6.12.0"})()

            adb_device = property(lambda self: self)

            def app_stop(self, package):
                self.calls.append(("stop", package))

            def app_start(self, package, wait):
                self.calls.append(("start", package, wait))

            def app_current(self):
                return {"package": PACKAGE, "activity": MAIN}

            def dump_hierarchy(self, compressed):
                root = ElementTree.Element("hierarchy")
                node(root, "main_tab_msg")
                node(root, "main_tab_msg_text", selected="true")
                pager = node(root, "chatPager")
                node(pager, "tv_tab", "聊天", selected="true")
                node(pager, "recycler_view")
                return ElementTree.tostring(root)

        device = Device()
        result = operate_soul({"device":"usb-test","action":"restart"},lambda _: device)
        self.assertEqual(result, {"version":"6.12.0"})
        self.assertEqual(device.calls, [("version",PACKAGE),("stop",PACKAGE),("start",PACKAGE,True)])

    def test_restart_recovers_when_a_soul_web_page_covers_the_inbox(self):
        class Device:
            def __init__(self):
                self.activity = WEB
                self.keys = []

            def app_current(self):
                return {"package":PACKAGE,"activity":self.activity}

            def press(self, key):
                self.keys.append(key)
                self.activity = MAIN

            def dump_hierarchy(self, compressed):
                root=ElementTree.Element("hierarchy")
                node(root,"main_tab_msg")
                node(root,"main_tab_msg_text",selected="true")
                pager=node(root,"chatPager")
                node(pager,"tv_tab","聊天",selected="true")
                node(pager,"recycler_view")
                return ElementTree.tostring(root)

        device=Device()
        _,_,listing=Soul(device).startup_inbox(True)
        self.assertEqual(listing.get("resource-id"),PREFIX+"recycler_view")
        self.assertEqual(device.keys,["back"])
