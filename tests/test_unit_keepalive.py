"""rm._req reuses one keep-alive connection per thread, and reopens it when the server dropped it while idle."""
import http.server, os, sys, threading, unittest
from unittest import mock
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import rm

class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"   # keep-alive
    peers = []
    def do_GET(self):
        H.peers.append(self.client_address[1])
        b = b"[]"; self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass

class KeepAlive(unittest.TestCase):
    def setUp(self):
        H.peers.clear()
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        base = "http://127.0.0.1:%d" % self.srv.server_address[1]
        self.p = [mock.patch.object(rm, "BASE", base), mock.patch.object(rm, "_PROXY", False), mock.patch.object(rm, "ALLOW", None),
                  mock.patch.dict(rm.ENV, {"RM_COMPANY": "x"})]
        for x in self.p: x.start()
        rm._CONN.c = None
    def tearDown(self):
        if getattr(rm._CONN, "c", None): rm._CONN.c.close(); rm._CONN.c = None
        for x in self.p: x.stop()
        self.srv.shutdown(); self.srv.server_close()

    def test_one_connection_for_several_requests(self):
        for _ in range(3): self.assertEqual(rm._req("GET", "/Units")[0], 200)
        self.assertEqual(len(set(H.peers)), 1, H.peers)

    def test_reconnects_when_the_server_closed_the_idle_connection(self):
        rm._req("GET", "/Units")
        rm._CONN.c.sock.shutdown(2)   # the connection died while idle (server timeout, load balancer)
        self.assertEqual(rm._req("GET", "/Units")[0], 200)
        self.assertEqual(len(set(H.peers)), 2)

    def test_each_thread_has_its_own_connection(self):
        def work(): rm._req("GET", "/Units"); rm._req("GET", "/Units"); rm._CONN.c.close()
        ts = [threading.Thread(target=work) for _ in range(2)]
        for t in ts: t.start()
        for t in ts: t.join()
        self.assertEqual(len(set(H.peers)), 2)

if __name__ == "__main__":
    unittest.main()
