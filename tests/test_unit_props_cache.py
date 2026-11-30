"""Live property list (no local/aliases.json, e.g. a hosted user): one Rent Manager read per 15 minutes, not one per call."""
import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server, rm

class PropsCache(unittest.TestCase):
    def setUp(self):
        self.calls = 0
        self.saved = (server._live_properties, server.ALIASES, server.PROPS_TTL)
        def live(): self.calls += 1; return [{"id": 1, "name": "Sample Court"}]
        server._live_properties = live
        server.ALIASES = "/nonexistent/aliases.json"
        server._LOC_PROPS.clear()
    def tearDown(self):
        server._live_properties, server.ALIASES, server.PROPS_TTL = self.saved
        server._LOC_PROPS.clear(); rm.set_location(None)

    def test_reused_within_ttl_and_refreshed_after(self):
        server.properties(); server.properties()
        self.assertEqual(self.calls, 1)
        server.PROPS_TTL = -1
        server.properties()
        self.assertEqual(self.calls, 2)

    def test_each_location_has_its_own_list(self):
        server.properties(); rm.set_location("3"); server.properties(); server.properties()
        self.assertEqual(self.calls, 2)

if __name__ == "__main__":
    unittest.main()
