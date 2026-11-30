"""Property directory: resolve finds a property from a street phrase, an owner LLC or a unit street address (invented data only)."""
import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server, rm

PROPS = [
    {"id": 1, "name": "Sample Court", "short": "SC", "active": True, "aliases": [], "billing": ["Alpha Holdings LLC"],
     "address": "123 Elm Street, Springfield, IL 62701", "owners": []},
    {"id": 2, "name": "Maple Commons", "short": "MC", "active": True, "aliases": [], "billing": ["Beta Partners LLC"],
     "address": "400 Main Street, Springfield, IL 62701", "owners": []},
    {"id": 3, "name": "Cedar Row", "short": "CR", "active": True, "aliases": [], "billing": ["Gamma Realty LLC"],
     "address": "", "owners": []},
    {"id": 4, "name": "Birch Place", "short": "BP", "active": True, "aliases": [], "billing": ["Delta LLC"],
     "address": "77 Oak Avenue, Springfield, IL 62701", "owners": []},
]
UNITS = [  # GET /Units rows (PropertyID + PrimaryAddress)
    {"UnitID": 10, "PropertyID": 3, "PrimaryAddress": {"Street": "910 Willow Rd Apt 4B", "City": "Springfield", "State": "IL"}},
    {"UnitID": 11, "PropertyID": 3, "PrimaryAddress": {"Street": "910 Willow Rd Apt 5B", "City": "Springfield", "State": "IL"}},
    {"UnitID": 12, "PropertyID": 3, "PrimaryAddress": {"Street": "912 Willow Rd #1", "City": "Springfield", "State": "IL"}},
    {"UnitID": 13, "PropertyID": 2, "PrimaryAddress": None},
    {"UnitID": 14, "PropertyID": 4, "PrimaryAddress": {"Street": "15 Pine St", "City": "Springfield", "State": "IL"}},
    {"UnitID": 15, "PropertyID": 1, "PrimaryAddress": {"Street": "15 Pine St Unit 2", "City": "Springfield", "State": "IL"}},
]

class Directory(unittest.TestCase):
    def setUp(self):
        self.unit_calls = 0
        self.saved = (server.properties, server._live_properties, server.fetch, server.UNITS_TTL)
        server.properties = lambda live=False: [dict(p) for p in PROPS]
        server._live_properties = lambda: [dict(p) for p in PROPS]
        def fetch(path, params, *a, **k):
            assert path == "/Units" and "PrimaryAddress" in params["embeds"]
            self.unit_calls += 1
            return server.Rows(UNITS), len(UNITS), 1, 200
        server.fetch = fetch
        server._LOC_UNITS.clear()
    def tearDown(self):
        server.properties, server._live_properties, server.fetch, server.UNITS_TTL = self.saved
        server._LOC_UNITS.clear(); rm.set_location(None)

    def ids(self, term): return server.resolve_property_ids(term)[0]

    def test_street_phrase_with_abbreviation_and_filler(self):
        self.assertEqual(self.ids("the Elm St building"), [1])
        self.assertEqual(self.ids("77 Oak Ave"), [4])

    def test_owner_llc(self):
        self.assertEqual(self.ids("Beta Partners"), [2])

    def test_clear_name_reads_no_units(self):
        self.assertEqual(self.ids("Maple Commons"), [2])
        self.assertEqual(self.unit_calls, 0)

    def test_unit_street_address(self):
        self.assertEqual(self.ids("910 Willow Road"), [3])
        self.assertEqual(self.ids("unit 4B on Willow"), [3])
        self.assertEqual(self.unit_calls, 1)   # cached

    def test_wrong_house_number_is_never_confident(self):
        with self.assertRaises(server.ToolError):
            self.ids("500 Main St")

    def test_same_street_in_two_properties_is_ambiguous(self):
        with self.assertRaisesRegex(server.ToolError, "ambiguous|confident"):
            self.ids("Pine Street")

    def test_unit_directory_dedupes_and_strips_designators(self):
        d = server._live_unit_addresses()
        self.assertEqual(sorted(d[3]), ["910 Willow Rd, Springfield, IL", "912 Willow Rd, Springfield, IL"])
        self.assertNotIn(2, d)

    def test_units_unreadable_falls_back(self):
        def boom(*a, **k): raise server.ToolError("HTTP 401")
        server.fetch = boom
        self.assertEqual(server.unit_addresses(), {})
        self.assertEqual(self.ids("Sample Court"), [1])

    def test_resolve_tool_names_the_unit_address(self):
        out = server.t_resolve("910 Willow Rd")
        self.assertIn("unit address", out)
        self.assertIn("Cedar Row", out)

    def test_cache_per_location_and_ttl(self):
        server.unit_addresses(); server.unit_addresses()
        rm.set_location("3"); server.unit_addresses()
        self.assertEqual(self.unit_calls, 2)
        server.UNITS_TTL = -1
        server.unit_addresses()
        self.assertEqual(self.unit_calls, 3)

if __name__ == "__main__":
    unittest.main()
