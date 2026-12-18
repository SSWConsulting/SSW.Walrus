"""Office / role / job title per respondent, from the public SSW.People site. No directory access.

The SSW.People site is a Gatsby build. Its people index page-data lists the static-query hashes;
one of them (the hash changes on every site rebuild) holds:

    data.allCRMData.nodes[]   {id, fullName, location, role, jobTitle, isActive, ...}
    data.people.nodes[]       {frontmatter: {id}, parent: {name: "First-Last"}}  (profile folder)

and each profile's own page-data carries result.pageContext.data.dataCRM.emailAddress.

Respondents are joined by email first: for each respondent not already in the previous roster,
the profiles that could be them by name (the ssw_people.py match, the same full name, or the same
last name) are fetched and their email hashed and compared with the personKey. When no page
confirms an email, a single CRM record with exactly the same full name is used, whatever email its
page shows. Else the plain ssw_people.py name match is used — unless that profile's page shows
a different email (someone else), or the match is on last name alone and that person is not
current staff. "name:" keys (no email) go straight to the
name match.

Only office, role ("Unknown" when empty), jobTitle, sswPeopleSlug and current (the feed's isActive)
are kept, plus pastStaffByFolder on the entries described next. A person who was in an earlier roster but is no longer in the feed at all is not current.
Nor is a respondent with no CRM record whose full name is a profile folder that has no CRM record
(and is the full name of no CRM record):
SSW.People keeps the folders of some past staff after the CRM drops them, and builds no page for them. The feed also
carries billing rates, emails and social links; none of it is ever written. If the site cannot be
read, the previous roster.json is kept as is.
"""
import hashlib
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import ssw_people  # noqa: E402

from .build import load_weeks, normalise_name, resolve_identities, _respondents  # noqa: E402

PAGE_DATA = "https://www.ssw.com.au/people/page-data"
INDEX_URL = f"{PAGE_DATA}/index/page-data.json"
TIMEOUT = 20


class RosterUnavailable(Exception):
    pass


def log(msg):
    sys.stderr.write(f"[fetch-roster] {msg}\n")


def _get_json(opener, url):
    req = urllib.request.Request(url, headers={"User-Agent": "ssw-walrus", "Accept": "application/json"})
    with opener(req, timeout=TIMEOUT) as resp:
        return json.loads(resp.read().decode("utf-8"))


def find_crm_data(opener):
    """The static-query `data` object that carries allCRMData.nodes."""
    try:
        hashes = _get_json(opener, INDEX_URL).get("staticQueryHashes") or []
    except Exception as e:  # noqa: BLE001
        raise RosterUnavailable(f"could not read the people index ({e})") from e
    for h in hashes:
        if not re.fullmatch(r"\d+", str(h)):
            continue
        try:
            data = _get_json(opener, f"{PAGE_DATA}/sq/d/{h}.json").get("data") or {}
        except Exception:  # noqa: BLE001 — other queries may 404; keep looking
            continue
        if isinstance((data.get("allCRMData") or {}).get("nodes"), list):
            return data
    raise RosterUnavailable("no static query with allCRMData.nodes")


def _email_key(email):
    return hashlib.sha256(email.strip().lower().encode("utf-8")).hexdigest()


def _folder_key(name):
    """A full name or profile folder, compared as a folder name: hyphens are spaces."""
    return normalise_name(str(name or "").replace("-", " "))


class _Site:
    """The CRM nodes, indexed by profile folder (e.g. "Alex-Jones")."""

    def __init__(self, data):
        nodes = [n for n in data["allCRMData"]["nodes"] if isinstance(n, dict) and n.get("id")]
        folders_by_id = {}
        for p in ((data.get("people") or {}).get("nodes") or []):
            pid = ((p or {}).get("frontmatter") or {}).get("id")
            folder = ((p or {}).get("parent") or {}).get("name")
            if pid and folder:
                folders_by_id.setdefault(pid, []).append(folder)
        self.name_counts = {}
        for n in nodes:
            norm = normalise_name(n.get("fullName"))
            self.name_counts[norm] = self.name_counts.get(norm, 0) + 1
        # Full names in the form a folder name takes ("Mary-Jane Smith" -> "mary jane smith").
        self.crm_folder_names = {_folder_key(n.get("fullName")) for n in nodes}
        self.node_by_folder = {}
        for n in nodes:
            folders = folders_by_id.get(n["id"])
            if folders:
                # "Adam-Cogan" over "Adam-Cogan-Chinese": the plain folder is the profile
                folder = sorted(folders, key=lambda f: (f.count("-"), len(f), f))[0]
            else:  # no profile page; the folder name is the full name, hyphenated
                folder = re.sub(r"\s+", "-", str(n.get("fullName") or "").strip())
            if folder and folder not in self.node_by_folder:
                self.node_by_folder[folder] = n
        self.folders = sorted(self.node_by_folder)
        self.has_page = {f for fs in folders_by_id.values() for f in fs}
        # Profile folders with no CRM record, by full name ("Chris-Schultz" -> "chris schultz").
        crm_ids = {n["id"] for n in nodes}
        self.orphans = {}
        for pid, folders in folders_by_id.items():
            if pid in crm_ids:
                continue
            for f in folders:
                self.orphans.setdefault(_folder_key(f), []).append(f)

    def past_staff_entry(self, name):
        """The entry for a respondent whose exact full name is one profile folder the CRM no longer
        lists, else None. None too when any CRM record has that full name: a current namesake may be
        them. The folder's page is gone (or redirects to alumni), so no slug is kept. The entry is
        marked pastStaffByFolder: the next run matches them again, so a CRM record found later wins.
        With no match and no CRM namesake, the next run keeps it, even when the folder has gone."""
        folders = self.orphans.get(_folder_key(name)) or []
        if len(folders) != 1 or self.has_crm_namesake(name):
            return None
        return {"office": None, "role": "Unknown", "jobTitle": None,
                "sswPeopleSlug": None, "current": False, "pastStaffByFolder": True}

    def has_crm_namesake(self, name):
        return _folder_key(name) in self.crm_folder_names

    def by_slug(self, slug):
        for f in self.folders:
            if f.lower() == (slug or "").lower():
                return f
        return None

    def candidates(self, name):
        resolved = ssw_people.resolve_slug(name, self.folders)
        norm = normalise_name(name)
        last = norm.split(" ")[-1] if norm else ""
        out = [resolved] if resolved else []
        out += [f for f in self.folders if normalise_name(self.node_by_folder[f].get("fullName")) == norm]
        out += [f for f in self.folders if last and f.lower().split("-")[-1] == last]
        return list(dict.fromkeys(out)), resolved

    def name_match_ok(self, name, folder):
        """ssw_people.resolve_slug also accepts a unique last name alone (nicknames: Tom for
        Thomas). Take that looser match only for a current staff member, so a respondent is never
        given the office of a past employee who merely shared their surname."""
        n = self.node_by_folder[folder]
        same_name = normalise_name(n.get("fullName")) == normalise_name(name) or \
            folder.lower() == normalise_name(name).replace(" ", "-")
        return same_name or bool(n.get("isActive"))

    def entry(self, folder):
        n = self.node_by_folder[folder]
        return {
            "office": str(n.get("location") or "").strip() or None,
            "role": str(n.get("role") or "").strip() or "Unknown",
            "jobTitle": str(n.get("jobTitle") or "").strip() or None,
            "sswPeopleSlug": folder.lower(),
            "current": bool(n.get("isActive")),
        }


def _respondent_keys(data_dir):
    """{final personKey: newest display name}, with name: keys merged the way the build merges them."""
    weeks, _ = load_weeks(data_dir)
    alias = resolve_identities(weeks)
    out = {}
    for _, cons in weeks:
        for name, pk, _ in _respondents(cons):
            out[alias.get(pk, pk)] = name
    return out


def _load_previous(path):
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(doc, dict) and isinstance(doc.get("people"), dict):
            return doc
    except (OSError, ValueError):
        pass
    return None


def fetch_roster(data_dir, opener=urllib.request.urlopen, now=None):
    data_dir = Path(data_dir)
    path = data_dir / "roster.json"
    previous = _load_previous(path)
    try:
        site = _Site(find_crm_data(opener))
    except RosterUnavailable as e:
        log(f"WARNING: {e}; keeping the previous roster")
        return previous or {"version": 1, "fetchedAt": None, "people": {}}

    emails = {}  # folder -> email key | None (page unreadable or no email)

    def email_of(folder):
        if folder not in emails:
            emails[folder] = None
            if folder in site.has_page:
                try:
                    page = _get_json(opener, f"{PAGE_DATA}/{folder.lower()}/page-data.json")
                    email = (((page.get("result") or {}).get("pageContext") or {}).get("data") or {}) \
                        .get("dataCRM", {}).get("emailAddress")
                    emails[folder] = _email_key(email) if isinstance(email, str) and email.strip() else None
                except Exception:  # noqa: BLE001 — treat as unconfirmed
                    pass
        return emails[folder]

    prev_people = (previous or {}).get("people") or {}
    people, matched = {}, {"email": 0, "name": 0, "kept": 0, "past": 0}
    for pk, name in sorted(_respondent_keys(data_dir).items()):
        prev = prev_people.get(pk)
        if prev and not prev.get("pastStaffByFolder"):
            folder = site.by_slug(prev_people[pk].get("sswPeopleSlug"))
            people[pk] = site.entry(folder) if folder else {**prev_people[pk], "current": False}
            matched["kept"] += 1
            continue
        candidates, resolved = site.candidates(name)
        found, rejected = None, set()
        if not pk.startswith("name:"):
            for f in candidates:
                e = email_of(f)
                if e == pk:
                    found = f
                    matched["email"] += 1
                    break
                if e is not None:
                    rejected.add(f)
        # One CRM record with exactly this full name is them, even when its page shows another
        # address: staff answer the form from an alias that the CRM does not list.
        exact = [f for f in site.folders if normalise_name(site.node_by_folder[f].get("fullName")) == normalise_name(name)]
        if not found and len(exact) == 1 and site.name_counts.get(normalise_name(name)) == 1:
            found = exact[0]
            matched["name"] += 1
        if not found and resolved and resolved not in rejected and site.name_match_ok(name, resolved):
            found = resolved
            matched["name"] += 1
        if found:
            people[pk] = site.entry(found)
        elif site.past_staff_entry(name):
            people[pk] = site.past_staff_entry(name)
            matched["past"] += 1
        elif prev and not site.has_crm_namesake(name):
            # Past staff by folder last time, and the folder has gone since: still past staff.
            people[pk] = prev
            matched["kept"] += 1

    doc = {"version": 1,
           "fetchedAt": now() if now else datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "people": people}
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(doc, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)
    log(f"roster: {len(people)} people ({matched['email']} by email, {matched['name']} by name, "
        f"{matched['kept']} kept from the last roster, {matched['past']} past staff by profile folder)")
    return doc
