"""Hosted mode (RM_HOSTED=1, docs/WEB.md): per-user worker never reads .env / .token_cache.json, never logs in,
uses its own data dir, and reports an ended session with a fixed marker. Each case runs in a fresh subprocess."""
import http.server, json, os, subprocess, sys, tempfile, threading, unittest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

class Fake(http.server.BaseHTTPRequestHandler):
    seen = []          # (method, path, token header)
    status = 200
    def _rec(self):
        Fake.seen.append((self.command, self.path.split("?")[0], self.headers.get("x-rm12api-apitoken")))
    def do_GET(self):
        self._rec(); body = b'[{"PropertyID": 1}]'
        self.send_response(Fake.status); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        self._rec(); self.send_response(500); self.end_headers()
    def log_message(self, *a): pass

def run(code, data_dir, extra=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("RM_")}
    allow = os.path.join(data_dir, "allow.re")
    with open(allow, "w") as f: f.write(r"^/(?:Properties|Properties/\d+)$")
    env.update({"RM_HOSTED": "1", "RM_DATA_DIR": data_dir, "RM_COMPANY": "examplecompany", "RM_MCP_LOG": "off", "RM_GET_ALLOW": allow}, **(extra or {}))
    env = {k: v for k, v in env.items() if v is not None}   # extra {"X": None} removes X
    p = subprocess.run([sys.executable, "-B", "-c", "import sys; sys.path.insert(0, %r)\n" % HERE + code],
                       cwd=HERE, env=env, capture_output=True, text=True, timeout=60)
    return p

class Hosted(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = "http://127.0.0.1:%d" % cls.srv.server_address[1]
    @classmethod
    def tearDownClass(cls): cls.srv.shutdown(); cls.srv.server_close()
    def setUp(self):
        Fake.seen.clear(); Fake.status = 200
        self.dir = tempfile.mkdtemp()

    def test_no_dotenv_and_paths_in_data_dir(self):
        p = run("import json, rm, server, mcp_skills\n"
                "print(json.dumps({'keys': sorted(k for k in rm.ENV if k.startswith('RM_')), 'tok': rm.TOKEN_FILE,"
                " 'local': server.LOCAL, 'out': server.OUT, 'roots': len(mcp_skills.ROOTS)}))", self.dir)
        self.assertEqual(p.returncode, 0, p.stderr)
        d = json.loads(p.stdout.strip().splitlines()[-1])
        self.assertNotIn("RM_PASSWORD", d["keys"]); self.assertNotIn("RM_USERNAME", d["keys"])
        for k in ("tok", "local", "out"):
            self.assertTrue(d[k].startswith(self.dir), k)
        self.assertEqual(d["roots"], 1)   # only the shipped skills/, never local/skills

    def test_token_from_file_and_401_is_session_expired_without_login(self):
        json.dump({"token": "tok-A", "ts": 0}, open(os.path.join(self.dir, "token.json"), "w"))
        code = "import rm\ntry:\n    rm.get('/Properties')\nexcept rm.RMError as e:\n    print('ERR', e)\n"
        # first call 200 with the file's token (age does not matter: the web server owns freshness)
        p = run("import rm\nprint(rm.get('/Properties')[0])", self.dir, {"RM_BASE_URL": self.base})
        self.assertEqual(p.stdout.strip(), "200", p.stderr)
        self.assertEqual(Fake.seen, [("GET", "/Properties", "tok-A")])
        Fake.seen.clear(); Fake.status = 401
        p = run(code, self.dir, {"RM_BASE_URL": self.base})
        self.assertIn("ERR RM_SESSION_EXPIRED", p.stdout, p.stderr)
        self.assertTrue(all(m == "GET" for m, _, _ in Fake.seen), Fake.seen)   # never a login POST

    def test_no_token_file_is_session_expired(self):
        p = run("import rm\ntry:\n    rm.get('/Properties')\nexcept rm.RMError as e:\n    print('ERR', e)", self.dir, {"RM_BASE_URL": self.base})
        self.assertIn("ERR RM_SESSION_EXPIRED", p.stdout, p.stderr)
        self.assertEqual(Fake.seen, [])

    def test_get_allowlist_and_override_headers_enforced_before_sending(self):
        json.dump({"token": "tok-A", "ts": 0}, open(os.path.join(self.dir, "token.json"), "w"))
        code = ("import rm\nfor p, h in [('/Properties/7', None), ('/Owners', None), ('/Owners/1/GenerateNACHAFile', None), ('/Properties', {'X-HTTP-Method-Override': 'DELETE'})]:\n"
                "    try:\n        print(p, rm.get(p, extra_headers=h)[0])\n    except rm.RMError as e:\n        print(p, 'REFUSED', e)\n")
        p = run(code, self.dir, {"RM_BASE_URL": self.base})
        out = p.stdout.splitlines()
        self.assertEqual(out[0], "/Properties/7 200", p.stderr)
        self.assertTrue(all("REFUSED" in l for l in out[1:]) and len(out) == 4, out)
        self.assertEqual([s[1] for s in Fake.seen], ["/Properties/7"], "only the allowed read was sent")

    def test_hosted_replies_never_show_server_paths(self):
        p = run("import server\nprint(server.delivery_mode())", self.dir, {"RM_DELIVERY": "file"})
        self.assertEqual(p.stdout.strip(), "mcp", p.stderr)

    def test_saved_file_lines_are_bare_paths_with_the_link_hint(self):
        # web/src/links.ts turns each "File: <path>" line (to end of line) into a download link: nothing may follow the path
        code = ("import os, server\np = os.path.join(server.out_dir(), 'files', 'rent roll 1.pdf')\n"
                "print(server.file_lines(p))")
        p = run(code, self.dir)
        lines = p.stdout.strip().splitlines()
        self.assertEqual(lines[0], "File: " + os.path.join(self.dir, "out", "files", "rent roll 1.pdf"), p.stderr)
        self.assertIn("download link", lines[1]); self.assertNotIn("this computer", lines[1])
        p = run("import server\nprint(server.file_hint())", self.dir)
        self.assertIn("download link", p.stdout); self.assertNotIn("their computer", p.stdout)

    def test_refuses_to_start_without_allowlist(self):
        self.assertNotEqual(run("import rm", self.dir, {"RM_GET_ALLOW": None}).returncode, 0)

    def test_refuses_to_start_without_data_dir_or_with_bad_company(self):
        self.assertNotEqual(run("import rm", self.dir, {"RM_DATA_DIR": None}).returncode, 0)
        self.assertNotEqual(run("import rm", self.dir, {"RM_COMPANY": "bad.host/x"}).returncode, 0)

if __name__ == "__main__":
    unittest.main()
