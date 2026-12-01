from __future__ import annotations

import base64
import hashlib
import hmac
import json
import struct
import sys
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlparse


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import reliable
import server


class RoomLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.store = server.RoomStore()
        self.room, self.host = self.store.create("Host")
        _, self.guest = self.store.join(self.room.code, "Guest")

    def test_expiry_and_departure_cleanup(self):
        self.guest.last_seen = time.time() - server.PARTICIPANT_TTL_SECONDS - 1
        with self.assertRaises(PermissionError):
            self.store.authenticate(self.room.code, self.guest.client_id, self.guest.session_token)
        self.assertNotIn(self.guest.client_id, self.room.participants)
        self.assertEqual(self.room.events[-1]["type"], "participant-left")

        _, guest2 = self.store.join(self.room.code, "Guest 2")
        self.store.leave(self.room.code, self.host.client_id, self.host.session_token)
        self.assertNotIn(self.room.code, self.store.rooms)
        self.assertEqual(self.room.events[-1]["type"], "room-closed")
        with self.assertRaises(PermissionError):
            self.store.authenticate(self.room.code, guest2.client_id, guest2.session_token)

    def test_room_ttl_and_abandoned_room_cleanup(self):
        self.room.created_at = time.time() - server.ROOM_TTL_SECONDS - 1
        with self.assertRaises(PermissionError):
            self.store.authenticate(self.room.code, self.host.client_id, self.host.session_token)
        self.assertNotIn(self.room.code, self.store.rooms)
        self.assertEqual(self.room.events[-1]["type"], "room-closed")

        room2, host2 = self.store.create("Stale host")
        host2.last_seen = time.time() - server.PARTICIPANT_TTL_SECONDS - 1
        self.store.create("New host")
        self.assertNotIn(room2.code, self.store.rooms)

    def test_room_capacity_and_slot_reuse(self):
        for index in range(server.MAX_PARTICIPANTS - 2):
            self.store.join(self.room.code, f"Guest {index}")
        with self.assertRaises(ValueError):
            self.store.join(self.room.code, "Overflow")
        self.store.leave(self.room.code, self.guest.client_id, self.guest.session_token)
        self.store.join(self.room.code, "Replacement")
        self.assertEqual(len(self.room.participants), server.MAX_PARTICIPANTS)

    def test_join_cursor_and_poll_timeout_rescan(self):
        cursor = self.guest.initial_sequence
        self.room.publish("signal", {"from": self.host.client_id, "data": {"channel": "voice"}}, self.guest.client_id)
        with patch.object(server, "STORE", self.store):
            handler = object.__new__(server.LiveHandler)
            response = handler.room_response(self.room, self.guest)
        self.assertEqual(response["sequence"], cursor)
        self.assertGreater(self.room.events[-1]["sequence"], response["sequence"])

        handler = object.__new__(server.LiveHandler)
        handler.bearer_token = lambda: self.guest.session_token
        replies = []
        handler.send_json = lambda payload: replies.append(payload)
        since = self.room.next_sequence - 1
        clock = [time.time()]

        def expire(timeout):
            clock[0] += timeout + 0.01
            self.room.publish("signal", {"from": self.host.client_id, "data": {"channel": "stage-stop"}}, self.guest.client_id)

        with patch.object(server, "STORE", self.store), patch.object(server.time, "time", lambda: clock[0]), \
                patch.object(self.room.condition, "wait", expire):
            handler.get_events(urlparse(f"/api/rooms/{self.room.code}/events?clientId={self.guest.client_id}&since={since}"))
        self.assertEqual(len(replies[0]["events"]), 1)
        self.assertEqual(replies[0]["events"][0]["sequence"], replies[0]["sequence"])


class LiveServerTests(unittest.TestCase):
    broadcast_env = {
        "SYNCAST_BROADCAST_ENABLED": "true",
        "SYNCAST_LIVEKIT_URL": "wss://test.example/Syncast/sfu",
        "SYNCAST_LIVEKIT_API_URL": "http://livekit:7880",
        "LIVEKIT_API_KEY": "testkey",
        "LIVEKIT_API_SECRET": "0123456789abcdef0123456789abcdef",
    }

    @classmethod
    def setUpClass(cls) -> None:
        server.STORE = server.RoomStore()
        cls.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.LiveHandler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=2)

    def request(self, method: str, path: str, payload: dict | None = None, token: str = ""):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=3)
        body = json.dumps(payload).encode() if payload is not None else None
        headers = {"Content-Type": "application/json"} if body else {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        data = json.loads(response.read())
        connection.close()
        return response.status, data

    def post_relay(self, code: str, user: dict, body: bytes, generation: str, sequence: int) -> int:
        connection = HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request(
            "POST",
            f"/api/rooms/{code}/relay?clientId={user['clientId']}",
            body=body,
            headers={
                "Authorization": f"Bearer {user['sessionToken']}",
                "Content-Type": "video/webm;codecs=vp8,opus",
                "X-Broadcast-Generation": generation,
                "X-Broadcast-Sequence": str(sequence),
            },
        )
        response = connection.getresponse()
        response.read()
        connection.close()
        return response.status

    def test_health_and_static_page(self) -> None:
        status, payload = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])

        connection = HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request("GET", "/")
        response = connection.getresponse()
        body = response.read().decode()
        connection.close()
        self.assertEqual(response.status, 200)
        self.assertIn('href="styles.css"', body)
        self.assertIn('src="app.js"', body)
        self.assertNotIn('href="/styles.css"', body)

    def test_room_signaling_auth_and_limits(self) -> None:
        status, payload = self.request("POST", "/api/rooms/ABC234/join", {"name": "Guest"})
        self.assertEqual(status, 404)
        self.assertIn("房间不存在", payload["error"])

        status, host = self.request("POST", "/api/rooms", {"name": "Host"})
        self.assertEqual(status, 201)
        code = host["roomCode"]
        status, guest = self.request("POST", f"/api/rooms/{code}/join", {"name": "Guest", "relayCapable": False})
        self.assertEqual(status, 200)
        guest_public = next(item for item in guest["participants"] if item["id"] == guest["clientId"])
        self.assertFalse(guest_public["relayCapable"])

        # Unauthenticated clientId spoofing is rejected; authenticated directed signal is delivered.
        signal = {"clientId": host["clientId"], "to": guest["clientId"], "data": {"channel": "voice", "candidate": {"candidate": "test"}}}
        self.assertEqual(self.request("POST", f"/api/rooms/{code}/signal", signal)[0], 401)
        self.assertEqual(self.request("POST", f"/api/rooms/{code}/signal", signal, host["sessionToken"])[0], 200)

        status, events = self.request(
            "GET", f"/api/rooms/{code}/events?clientId={guest['clientId']}&since={guest['sequence']}", token=guest["sessionToken"]
        )
        self.assertEqual(status, 200)
        signals = [event for event in events["events"] if event["type"] == "signal"]
        self.assertEqual(signals[0]["payload"]["from"], host["clientId"])

        # Invalid since, oversized signal body, and room capacity limit.
        self.assertEqual(
            self.request("GET", f"/api/rooms/{code}/events?clientId={guest['clientId']}&since=bad", token=guest["sessionToken"])[0],
            400,
        )
        oversized = {"clientId": host["clientId"], "to": guest["clientId"], "data": {"blob": "a" * (server.MAX_SIGNAL_BYTES + 100)}}
        self.assertEqual(self.request("POST", f"/api/rooms/{code}/signal", oversized, host["sessionToken"])[0], 400)
        with patch.object(server, "MAX_ROOMS", len(server.STORE.rooms)):
            self.assertEqual(self.request("POST", "/api/rooms", {"name": "Overflow"})[0], 503)
        self.request("DELETE", f"/api/rooms/{code}?clientId={host['clientId']}", token=host["sessionToken"])

    def test_ice_configuration_stays_stun_only(self) -> None:
        environment = {
            "RTC_STUN_URLS": "stun:rtc.example.com:3478,turn:bad.example.com:3478",
            "RTC_TURN_URLS": "turn:rtc.example.com:3478?transport=udp",
            "RTC_TURN_SECRET": "test-secret",
        }
        with patch.dict(server.os.environ, environment, clear=True):
            _, host = self.request("POST", "/api/rooms", {"name": "Host"})
            self.assertEqual(host["iceRefreshSeconds"], 0)
            status, refreshed = self.request(
                "GET", f"/api/rooms/{host['roomCode']}/ice?clientId={host['clientId']}", token=host["sessionToken"]
            )
            self.assertEqual(status, 200)
            self.assertEqual(refreshed["iceServers"], [{"urls": ["stun:rtc.example.com:3478"]}])

    def test_broadcast_disabled_rejects_server_requests(self):
        for env in [{}, {**self.broadcast_env, "LIVEKIT_API_SECRET": "short"}]:
            with patch.dict(server.os.environ, env, clear=True):
                _, host = self.request("POST", "/api/rooms", {"name": "Host", "mediaTransport": "server"})
                self.assertFalse(host["broadcastAvailable"])
                self.assertEqual(host["mediaTransport"], "p2p")
                self.assertEqual(
                    self.request("POST", f"/api/rooms/{host['roomCode']}/broadcast-token",
                                 {"clientId": host["clientId"]}, host["sessionToken"])[0],
                    400,
                )
                self.assertEqual(
                    self.request("POST", f"/api/rooms/{host['roomCode']}/transport",
                                 {"clientId": host["clientId"], "mediaTransport": "server"}, host["sessionToken"])[0],
                    400,
                )

    def test_broadcast_tokens_require_session_and_limit_publishers(self):
        with patch.dict(server.os.environ, self.broadcast_env, clear=True):
            _, host = self.request("POST", "/api/rooms", {"name": "Host"})
            _, guest = self.request("POST", f"/api/rooms/{host['roomCode']}/join", {"name": "Guest"})
            endpoint = f"/api/rooms/{host['roomCode']}/broadcast-token"
            for user in [host, guest]:
                self.assertEqual(self.request("POST", endpoint, {"clientId": user["clientId"]})[0], 401)
                status, data = self.request("POST", endpoint, {"clientId": user["clientId"]}, user["sessionToken"])
                self.assertEqual(status, 200)
                self.assertEqual(data["url"], self.broadcast_env["SYNCAST_LIVEKIT_URL"])
                header, body, signature = data["token"].split(".")
                expected = hmac.new(self.broadcast_env["LIVEKIT_API_SECRET"].encode(), f"{header}.{body}".encode(), hashlib.sha256).digest()
                self.assertEqual(base64.urlsafe_b64decode(signature + "=="), expected)
                claims = json.loads(base64.urlsafe_b64decode(body + "=="))
                self.assertEqual(claims["sub"], user["clientId"])
                self.assertEqual(claims["video"]["room"], f"syncast-{host['roomCode']}-{host['clientId']}")
                self.assertNotIn("roomAdmin", claims["video"])
                self.assertNotIn(self.broadcast_env["LIVEKIT_API_SECRET"], json.dumps(data))
                expected_sources = ["microphone", "screen_share", "screen_share_audio"] if user["isHost"] else ["microphone"]
                self.assertEqual(claims["video"]["canPublishSources"], expected_sources)
            self.assertEqual(self.request("POST", endpoint, {"clientId": host["clientId"]}, guest["sessionToken"])[0], 401)
            self.request("DELETE", f"/api/rooms/{host['roomCode']}?clientId={guest['clientId']}", token=guest["sessionToken"])
            self.assertEqual(self.request("POST", endpoint, {"clientId": guest["clientId"]}, guest["sessionToken"])[0], 401)

    def test_transport_and_stage_snapshots_are_host_only_and_versioned(self):
        with patch.dict(server.os.environ, self.broadcast_env, clear=True):
            _, host = self.request("POST", "/api/rooms", {"name": "Host", "mediaTransport": "server"})
            code = host["roomCode"]
            _, guest = self.request("POST", f"/api/rooms/{code}/join", {"name": "Guest"})
            self.assertEqual(guest["mediaTransport"], "server")

            endpoint = f"/api/rooms/{code}/transport"
            self.assertEqual(self.request("POST", endpoint, {"clientId": guest["clientId"], "mediaTransport": "p2p"}, guest["sessionToken"])[0], 401)
            status, data = self.request("POST", endpoint, {"clientId": host["clientId"], "mediaTransport": "p2p"}, host["sessionToken"])
            self.assertEqual((status, data), (200, {"mediaTransport": "p2p", "transportVersion": 1, "topologyMode": "direct"}))
            _, late = self.request("POST", f"/api/rooms/{code}/join", {"name": "Late"})
            self.assertEqual((late["mediaTransport"], late["transportVersion"]), ("p2p", 1))
            self.assertEqual(self.request("POST", endpoint, {"clientId": host["clientId"], "mediaTransport": "bad"}, host["sessionToken"])[0], 400)

            stage_payload = {"clientId": guest["clientId"], "transportVersion": 1,
                             "source": {"live": True, "hasAudio": True, "audioEnabled": True}, "nodes": {}}
            self.assertEqual(self.request("POST", f"/api/rooms/{code}/stage", stage_payload, guest["sessionToken"])[0], 401)
            stage_payload["clientId"] = host["clientId"]
            status, topology = self.request("POST", f"/api/rooms/{code}/stage", stage_payload, host["sessionToken"])
            self.assertEqual((status, topology["version"]), (200, 1))
            state_path = f"/api/rooms/{code}/state?clientId={guest['clientId']}"
            self.assertEqual(self.request("GET", state_path)[0], 401)
            status, snapshot = self.request("GET", state_path, token=guest["sessionToken"])
            self.assertEqual(status, 200)
            self.assertEqual(snapshot["stageTopology"], topology)
            self.assertEqual({p["id"] for p in snapshot["participants"]}, {host["clientId"], guest["clientId"], late["clientId"]})
            stage_payload["transportVersion"] = 99
            self.assertEqual(self.request("POST", f"/api/rooms/{code}/stage", stage_payload, host["sessionToken"])[0], 400)

    def test_reliable_media_auth_and_lifecycle(self):
        with patch.dict(server.os.environ, self.broadcast_env, clear=True):
            _, host = self.request("POST", "/api/rooms", {"name": "Host", "mediaTransport": "server"})
            code = host["roomCode"]
            _, guest = self.request("POST", f"/api/rooms/{code}/join", {"name": "Guest"})
            self.request("POST", f"/api/rooms/{code}/stage", {"clientId": host["clientId"], "transportVersion": 0,
                "source": {"live": True, "reliable": True}, "nodes": {}}, host["sessionToken"])
            body = b"init" + reliable.CLUSTER + b"\xe7\x81\x00\xa3\x85\x81\x00\x00\x80x"
            self.assertEqual(self.post_relay(code, guest, body, "gen1", 0), 401)
            self.assertEqual(self.post_relay(code, host, body, "gen1", 0), 200)
            self.assertEqual(self.post_relay(code, host, body, "gen1", 0), 200)

            path = f"/api/rooms/{code}/relay?clientId={guest['clientId']}"
            self.assertEqual(self.request("GET", path)[0], 401)
            connection = HTTPConnection("127.0.0.1", self.port, timeout=3)
            connection.request("GET", path, headers={"Authorization": f"Bearer {guest['sessionToken']}"})
            response = connection.getresponse()
            self.assertEqual(response.getheader("X-Accel-Buffering"), "no")
            length = struct.unpack("!I", response.read(4))[0]
            metadata = json.loads(response.read(length))
            self.assertTrue(metadata["reset"])
            self.assertEqual(response.read(metadata["bytes"]), body)
            connection.close()

            # Stopping share closes relay and rejects stale uploads even when reliable=True.
            self.request("POST", f"/api/rooms/{code}/stage", {"clientId": host["clientId"], "transportVersion": 0,
                "source": {"live": False, "reliable": True}, "nodes": {}}, host["sessionToken"])
            self.assertFalse(server.STORE.rooms[code].relay.active)
            self.assertEqual(self.post_relay(code, host, body, "gen1", 1), 400)

            # Restarting share reactivates relay while keeping old generation retired.
            self.request("POST", f"/api/rooms/{code}/stage", {"clientId": host["clientId"], "transportVersion": 0,
                "source": {"live": True, "reliable": True}, "nodes": {}}, host["sessionToken"])
            self.assertTrue(server.STORE.rooms[code].relay.active)
            self.assertEqual(self.post_relay(code, host, body, "gen1", 0), 400)
            self.assertEqual(self.post_relay(code, host, body, "gen2", 0), 200)

            # Switching to P2P closes relay and clears reliable flag on stage snapshot.
            self.request("POST", f"/api/rooms/{code}/transport", {"clientId": host["clientId"],
                "mediaTransport": "p2p", "topologyMode": "direct"}, host["sessionToken"])
            self.assertFalse(server.STORE.rooms[code].relay.active)
            status, stage = self.request("POST", f"/api/rooms/{code}/stage", {"clientId": host["clientId"],
                "transportVersion": 1, "source": {"live": True, "reliable": True}, "nodes": {}}, host["sessionToken"])
            self.assertEqual((status, stage["source"]["reliable"]), (200, False))
            self.assertFalse(server.STORE.rooms[code].relay.active)
            self.request("DELETE", f"/api/rooms/{code}?clientId={host['clientId']}", token=host["sessionToken"])

    def test_ensure_certificate_classifies_hostname_as_dns_san(self):
        with tempfile.TemporaryDirectory() as tmp:
            cert_dir = Path(tmp)
            captured = {}

            def fake_run(cmd, **kwargs):
                if cmd[0] == "hostname":
                    raise OSError("no hostname -I")
                captured["cmd"] = cmd
                (cert_dir / "key.pem").write_text("key")
                (cert_dir / "cert.pem").write_text("cert")

            with patch.object(server, "CERT_DIR", cert_dir), patch.object(server.subprocess, "run", side_effect=fake_run):
                server.ensure_certificate("syncast.local")
            san = captured["cmd"][-1]
            self.assertIn("DNS:syncast.local", san)
            self.assertNotIn("IP:syncast.local", san)


if __name__ == "__main__":
    unittest.main()
