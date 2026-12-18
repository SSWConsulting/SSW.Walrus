#!/usr/bin/env python3
"""Self-check for the SSW.People roster fetch (office / role / job title by personKey).
Run: python3 templates/test_roster.py

No network: every URL is served by a fake opener. Everyone here is made up; the JSON shapes
mirror the public SSW.People Gatsby page-data (index -> staticQueryHashes -> sq/d/{hash}.json
with data.allCRMData.nodes + data.people.nodes, and page-data/{slug}/page-data.json).
"""
import hashlib
import io
import json
import shutil
import sys
import tempfile
import urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from warehouse import roster  # noqa: E402

BASE = "https://www.ssw.com.au/people/page-data"
CRM_HASH = "3848454132"


def key(email):
    return hashlib.sha256(email.strip().lower().encode()).hexdigest()


def crm(id_, name, location="Sydney", role="Developers", title="Software Engineer", active=True):
    return {"id": id_, "fullName": name, "location": location, "role": role, "jobTitle": f" {title}",
            "isActive": active, "nickname": "", "billingRate": 999, "skills": "C#"}


NODES = [
    crm("id-alex", "Alex Jones", "Brisbane"),
    crm("id-beth", "Beth Jones", "Melbourne", "Designers", "UX Designer"),
    crm("id-sam", "Sam Smith", "Sydney"),
    crm("id-samuel", "Samuel Smith", "Newcastle", "Managers", "Account Manager"),
    crm("id-chloe", "Chloe Patel", "Melbourne", "", "UX Designer"),
    crm("id-dan", "Dan Wright", "Sydney", "Developers", "Solution Architect", active=False),
]
FOLDERS = {"id-alex": "Alex-Jones", "id-beth": "Beth-Jones", "id-sam": "Sam-Smith", "id-samuel": "Samuel-Smith",
           "id-chloe": "Chloe-Patel", "id-dan": "Dan-Wright"}
EMAILS = {"alex-jones": "aj@example.com", "beth-jones": "beth@example.com", "sam-smith": "sam.a@example.com",
          "samuel-smith": "Sam.B@Example.com ", "chloe-patel": "chloe@example.com", "dan-wright": "dan@example.com"}


def person_page(slug):
    return {"result": {"pageContext": {"slug": slug, "data": {"dataCRM": {
        "emailAddress": EMAILS[slug], "billingRate": 999, "linkedInUrl": "https://linkedin.example/x",
        "twitterUsername": "x", "fullName": slug}}}}}


def site(nodes=NODES, folders=FOLDERS):
    people = [{"frontmatter": {"id": i}, "parent": {"name": f}} for i, f in folders.items()]
    people.append({"frontmatter": {"id": "id-alex"}, "parent": {"name": "Alex-Jones-Chinese"}})
    return {
        f"{BASE}/index/page-data.json": {"staticQueryHashes": ["1065306547", "2804717146", CRM_HASH, "999"]},
        f"{BASE}/sq/d/1065306547.json": {"data": {"allMegaMenuGroup": {"nodes": []}}},
        f"{BASE}/sq/d/2804717146.json": {"data": {"site": {"siteMetadata": {}}}},
        f"{BASE}/sq/d/999.json": urllib.error.HTTPError("u", 404, "nf", {}, None),
        f"{BASE}/sq/d/{CRM_HASH}.json": {"data": {"people": {"nodes": people}, "allCRMData": {"nodes": nodes}}},
        **{f"{BASE}/{s}/page-data.json": person_page(s) for s in EMAILS},
    }


class FakeOpener:
    def __init__(self, pages):
        self.pages, self.calls = pages, []

    def __call__(self, req, timeout=None):
        url = getattr(req, "full_url", req)
        self.calls.append(url)
        page = self.pages.get(url, urllib.error.HTTPError(url, 404, "not found", {}, None))
        if isinstance(page, Exception):
            raise page
        return io.BytesIO(json.dumps(page).encode())


def data_dir(respondents, previous=None):
    """respondents: [(name, personKey)] in one stored week."""
    root = Path(tempfile.mkdtemp())
    w = root / "weeks" / "2026-11-27-ctf-x"
    w.mkdir(parents=True)
    (w / "week.json").write_text(json.dumps({"version": 1, "weekId": "2026-11-27-ctf-x", "surveyDate": "2026-11-27"}))
    (w / "consolidated.json").write_text(json.dumps({"people": {"respondents": [
        {"name": n, "personKey": k, "answers": []} for n, k in respondents]}}))
    if previous is not None:
        (root / "roster.json").write_text(json.dumps(previous))
    return root


def fetch(root, pages=None):
    opener = FakeOpener(pages or site())
    doc = roster.fetch_roster(root, opener=opener, now=lambda: "2026-12-04T00:00:00Z")
    return doc, opener


def test_finds_static_query_hash_with_crm_nodes():
    pages = site()
    assert roster.find_crm_data(FakeOpener(pages))["allCRMData"]["nodes"][0]["fullName"] == "Alex Jones"
    pages[f"{BASE}/sq/d/{CRM_HASH}.json"] = {"data": {"site": {}}}
    try:
        roster.find_crm_data(FakeOpener(pages))
    except roster.RosterUnavailable:
        pass
    else:
        raise AssertionError("expected RosterUnavailable when no hash has allCRMData")


def test_joins_by_email_hash_first():
    # "AJ Jones" is ambiguous by name (two Joneses): the email on Alex's page settles it.
    # "Sam Smith" resolves by name to Sam-Smith, but the email belongs to Samuel-Smith.
    aj, sam = key("aj@example.com"), key("sam.b@example.com")
    doc, opener = fetch(data_dir([("AJ Jones", aj), ("Sam Smith", sam)]))
    assert doc["people"][aj]["sswPeopleSlug"] == "alex-jones" and doc["people"][aj]["office"] == "Brisbane"
    assert doc["people"][sam] == {"office": "Newcastle", "role": "Managers", "jobTitle": "Account Manager",
                                  "sswPeopleSlug": "samuel-smith", "current": True}, doc["people"][sam]


def test_falls_back_to_name():
    beth, dan = "name:beth jones", key("dan.other@example.com")
    pages = site()
    pages[f"{BASE}/chloe-patel/page-data.json"] = urllib.error.URLError("down")
    doc, opener = fetch(data_dir([("Beth Jones [SSW]", beth), ("Chloe Patel", key("chloe2@example.com")),
                                  ("Dan Wright", dan)]), pages)
    # a name: key goes straight to the name match, with no page fetch
    assert doc["people"][beth] == {"office": "Melbourne", "role": "Designers", "jobTitle": "UX Designer",
                                   "sswPeopleSlug": "beth-jones", "current": True}, doc["people"][beth]
    assert f"{BASE}/beth-jones/page-data.json" not in opener.calls
    # the page could not be read, so the name match stands
    assert doc["people"][key("chloe2@example.com")]["sswPeopleSlug"] == "chloe-patel"
    # Dan's page names a different email, but his is the only record with that full name: an alias
    assert doc["people"][dan]["sswPeopleSlug"] == "dan-wright" and doc["people"][dan]["current"] is False


def test_nickname_match_with_a_different_email_is_someone_else():
    # "Clo Patel" resolves to Chloe-Patel only through the resolver (same initial, the one Patel),
    # not by full name. Chloe's page names another email, so that profile is someone else.
    clo = key("clo@example.com")
    doc, _ = fetch(data_dir([("Clo Patel", clo)]))
    assert clo not in doc["people"], doc["people"].get(clo)
    doc, _ = fetch(data_dir([("Clo Patel", key("chloe@example.com"))]))
    assert doc["people"][key("chloe@example.com")]["sswPeopleSlug"] == "chloe-patel"


def test_two_crm_records_with_the_same_name_need_the_email():
    # A second Dan Wright with no profile page maps to the same folder. The name is not unique, so
    # Dan's page naming another email still means someone else.
    dan = key("dan.other@example.com")
    nodes = NODES + [crm("id-dan2", "Dan Wright", "Perth")]
    doc, _ = fetch(data_dir([("Dan Wright", dan)]), site(nodes))
    assert dan not in doc["people"], doc["people"].get(dan)


def test_exact_full_name_matches_when_the_resolver_cannot():
    # A hyphenated last name splits differently in the folder, so the resolver finds nothing, and
    # a past employee has no page to confirm an email. The one record with the same full name is them.
    nodes = NODES + [crm("id-chris", "Chris Morford-Waite", "Melbourne", active=False)]
    folders = {**FOLDERS, "id-chris": "Chris-Morford-Waite"}
    chris = key("chris@example.com")
    doc, _ = fetch(data_dir([("Chris Morford-Waite", chris)]), site(nodes, folders))
    assert doc["people"][chris]["sswPeopleSlug"] == "chris-morford-waite", doc["people"].get(chris)
    assert doc["people"][chris]["current"] is False


def test_empty_role_is_unknown():
    doc, _ = fetch(data_dir([("Chloe Patel", key("chloe@example.com"))]))
    assert doc["people"][key("chloe@example.com")]["role"] == "Unknown"


def test_keeps_only_allowed_fields():
    doc, _ = fetch(data_dir([("AJ Jones", key("aj@example.com")), ("Chloe Patel", key("chloe@example.com"))]))
    for entry in doc["people"].values():
        assert set(entry) == {"office", "role", "jobTitle", "sswPeopleSlug", "current"}, entry
    text = json.dumps(doc)
    for banned in ("billingRate", "999", "linkedin", "twitter", "@", "skills", "C#"):
        assert banned not in text, banned
    assert doc["version"] == 1 and doc["fetchedAt"] == "2026-12-04T00:00:00Z"


def test_writes_roster_json():
    root = data_dir([("AJ Jones", key("aj@example.com"))])
    doc, _ = fetch(root)
    assert json.loads((root / "roster.json").read_text()) == doc


def test_fetch_failure_keeps_previous_roster():
    previous = {"version": 1, "fetchedAt": "2026-11-01T00:00:00Z",
                "people": {"k1": {"office": "Sydney", "role": "Developers", "jobTitle": "x", "sswPeopleSlug": "a-b"}}}
    root = data_dir([("AJ Jones", key("aj@example.com"))], previous)
    pages = site()
    pages[f"{BASE}/index/page-data.json"] = urllib.error.URLError("offline")
    doc, _ = fetch(root, pages)
    assert doc == previous
    assert json.loads((root / "roster.json").read_text()) == previous
    # and with no previous roster, an empty one comes back and nothing is written
    root2 = data_dir([("AJ Jones", key("aj@example.com"))])
    doc2, _ = fetch(root2, pages)
    assert doc2["people"] == {} and not (root2 / "roster.json").exists()


def test_person_pages_only_for_new_respondents():
    aj, beth = key("aj@example.com"), key("beth@example.com")
    previous = {"version": 1, "fetchedAt": "x", "people": {
        aj: {"office": "Perth", "role": "Developers", "jobTitle": "old", "sswPeopleSlug": "alex-jones"}}}
    doc, opener = fetch(data_dir([("AJ Jones", aj), ("Beth Jones", beth)], previous))
    person_calls = [c for c in opener.calls if "/sq/" not in c and "/index/" not in c]
    assert f"{BASE}/alex-jones/page-data.json" not in person_calls, person_calls
    assert f"{BASE}/beth-jones/page-data.json" in person_calls
    # existing entries are refreshed from the current CRM snapshot
    assert doc["people"][aj]["office"] == "Brisbane" and doc["people"][aj]["jobTitle"] == "Software Engineer"


def test_last_name_only_match_needs_a_current_person():
    # Dan Wright is past staff. "Ben Wright" shares only his last name, so no match;
    # Dan's own name still matches him.
    doc, _ = fetch(data_dir([("Ben Wright", "name:ben wright"), ("Dan Wright", "name:dan wright")]))
    assert "name:ben wright" not in doc["people"]
    assert doc["people"]["name:dan wright"]["sswPeopleSlug"] == "dan-wright"
    assert doc["people"]["name:dan wright"]["current"] is False


def test_person_gone_from_the_feed_is_past_staff():
    gone = key("gone@example.com")
    previous = {"version": 1, "fetchedAt": "x", "people": {
        gone: {"office": "Perth", "role": "Developers", "jobTitle": "x", "sswPeopleSlug": "no-longer-here"}}}
    doc, _ = fetch(data_dir([("Gone Person", gone)], previous))
    assert doc["people"][gone] == {**previous["people"][gone], "current": False}


def test_profile_folder_with_no_crm_record_is_past_staff():
    # SSW.People keeps "Gary-Kent" in its profile list after the CRM drops him, and builds no page.
    pages = site()
    sq = pages[f"{BASE}/sq/d/{CRM_HASH}.json"]["data"]
    sq["people"]["nodes"].append({"frontmatter": {"id": "id-gary"}, "parent": {"name": "Gary-Kent"}})
    gary, gareth = key("gary@example.com"), key("gareth@example.com")
    doc, _ = fetch(data_dir([("Gary Kent", gary), ("Gareth Kent", gareth)]), pages)
    assert doc["people"][gary] == {"office": None, "role": "Unknown", "jobTitle": None, "sswPeopleSlug": None,
                                   "current": False, "pastStaffByFolder": True}, doc["people"].get(gary)
    # Only an exact full name: a namesake by last name stays unknown.
    assert gareth not in doc["people"], doc["people"].get(gareth)
    # A CRM record always wins over an orphan folder of the same name.
    sq["people"]["nodes"].append({"frontmatter": {"id": "id-old"}, "parent": {"name": "Beth-Jones"}})
    doc, _ = fetch(data_dir([("Beth Jones", key("beth@example.com"))]), pages)
    assert doc["people"][key("beth@example.com")]["current"] is True


def test_orphan_folder_never_overrides_a_crm_namesake():
    # Two CRM records named Beth Jones block the name match, and an alias email confirms neither.
    # An old Beth-Jones folder with no CRM record must not then make this person past staff.
    pages = site()
    sq = pages[f"{BASE}/sq/d/{CRM_HASH}.json"]["data"]
    twin = dict(next(n for n in sq["allCRMData"]["nodes"] if n["fullName"] == "Beth Jones"), id="id-beth-2")
    sq["allCRMData"]["nodes"].append(twin)
    sq["people"]["nodes"].append({"frontmatter": {"id": "id-old"}, "parent": {"name": "Beth-Jones"}})
    alias = key("beth.alias@example.com")
    doc, _ = fetch(data_dir([("Beth Jones", alias)]), pages)
    assert doc["people"].get(alias, {}).get("current") is not False, doc["people"].get(alias)


def test_past_staff_by_folder_is_worked_out_again_each_run():
    # Last run made Gary past staff by folder. He is now back in the CRM, so this run finds him.
    gary = key("gary@example.com")
    previous = {"version": 1, "fetchedAt": "x", "people": {gary: {
        "office": None, "role": "Unknown", "jobTitle": None, "sswPeopleSlug": None,
        "current": False, "pastStaffByFolder": True}}}
    nodes = NODES + [crm("id-gary", "Gary Kent", "Perth")]
    folders = {**FOLDERS, "id-gary": "Gary-Kent"}
    doc, _ = fetch(data_dir([("Gary Kent", gary)], previous), site(nodes, folders))
    assert doc["people"][gary]["current"] is True, doc["people"][gary]
    assert "pastStaffByFolder" not in doc["people"][gary]


def test_past_staff_by_folder_is_kept_when_the_folder_goes():
    # Last run made Gary past staff by folder. SSW.People has since deleted the folder too.
    gary = key("gary@example.com")
    entry = {"office": None, "role": "Unknown", "jobTitle": None, "sswPeopleSlug": None,
             "current": False, "pastStaffByFolder": True}
    doc, _ = fetch(data_dir([("Gary Kent", gary)], {"version": 1, "fetchedAt": "x", "people": {gary: entry}}))
    assert doc["people"].get(gary) == entry, doc["people"].get(gary)


def test_hyphenated_first_name_matches_its_profile_folder():
    pages = site()
    sq = pages[f"{BASE}/sq/d/{CRM_HASH}.json"]["data"]
    sq["people"]["nodes"].append({"frontmatter": {"id": "id-mj"}, "parent": {"name": "Mary-Jane-Smith"}})
    mj = key("mj@example.com")
    doc, _ = fetch(data_dir([("Mary-Jane Smith", mj)]), pages)
    assert doc["people"].get(mj, {}).get("pastStaffByFolder") is True, doc["people"].get(mj)


def test_name_key_merged_into_email_key_is_not_looked_up_twice():
    beth = key("beth@example.com")
    root = data_dir([("Beth Jones", beth)])
    w = root / "weeks" / "2026-01-01-ctf-old"
    w.mkdir()
    (w / "week.json").write_text(json.dumps({"version": 1, "weekId": "2026-01-01-ctf-old"}))
    (w / "consolidated.json").write_text(json.dumps({"people": {"respondents": [
        {"name": "Beth Jones", "personKey": "name:beth jones", "answers": []}]}}))
    doc, _ = fetch(root)
    assert set(doc["people"]) == {beth}


def test_cli_uses_data_dir():
    import subprocess
    root = data_dir([("AJ Jones", key("aj@example.com"))])
    r = subprocess.run([sys.executable, str(HERE / "fetch-roster.py")], capture_output=True, text=True)
    assert r.returncode != 0
    shutil.rmtree(root)


def main():
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS {name}")
        except Exception as e:  # noqa: BLE001
            failed += 1
            print(f"FAIL {name}: {type(e).__name__}: {e}")
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
