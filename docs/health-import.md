# Bulk health imports

Three actions bring many health records in at once, from a tracker's export or from an agent reading a report. Each
is `POST /api/actions/<name>` and, for a person's agent, an MCP tool with the dots as underscores. Load them in this
order, so the days can name the markers:

1. `health.import_biomarkers` with `{ markers: [...] }`: `health.save_biomarker`'s fields plus `importKey`. Needs the
   right to keep Healthcare's lists (Owner and Adults).
2. `health.import_results` with `{ memberId?, days: [...] }`: at most 100 days and 2,000 results in one call.
3. `health.import_notes` with `{ memberId?, notes: [...] }`: `health.save_note`'s fields plus `importKey`, without the
   fields that tie a note to one record. At most 1,000 in one call.

`memberId` is whose health it is; leave it out for your own. An agent imports for its own person,
and for anyone who gave its person access to their health in Family.

## A day

```json
{
  "importKey": "garmin:day:2025-06-13",
  "test": { "collectedOn": "2025-06-13", "name": "Garmin daily data", "sourceType": "device", "visibility": "only_me" },
  "results": [
    { "importKey": "garmin:2025-06-13:resting_hr", "biomarkerKey": "resting-heart-rate", "value": 61, "unit": "bpm" }
  ]
}
```

`test` takes `health.save_test`'s fields but `visitId`. A result takes `health.save_result`'s fields; its draw is the
day it is nested in. Its marker is found by `biomarkerId`, else `biomarkerKey`, else `biomarker`, which may be a LOINC
code, a key, a name or an alias, matched in that order. When a result gives no `valueCanonical`, it is worked out from
the marker's unit conversions where the marker has them.

## Import keys

Every marker, day, result and note carries an `importKey`, the sender's own name for it, the same each time it is sent.
Sending a record again changes only the fields that differ, and adds nothing:

- A marker's key is the household's; a draw's, a result's and a note's are the person's, so two people's trackers can
  use the same names.
- A day with a new key claims a draw already there that no import has claimed: the one with its accession number, else
  the one from the same day, source and name, if it is seen by no more people than the day's `visibility` asks. Otherwise it makes one. A marker with a new key claims the catalogue's
  marker with the same `key`.
- A result's key stays with its draw: the same key under another day is refused.
- An import never changes who sees a record already there. `visibility` applies only to the records it makes.
- Someone who can't see a record is told nothing of it: a key on one is free for them to use, and makes a record of its
  own.
- A key on a record more people see than the `visibility` sent is refused (`SEEN_BY_MORE`), and nothing on it changes.
  Change who sees that record first, or leave `visibility` out.
- A deleted record keeps its key, also once it is gone for good, and the import skips it rather than bring it back.

## The answer

Each list is answered with counts and the entries that weren't saved, by their place in the list:

```json
{
  "created": 3,
  "updated": 1,
  "unchanged": 40,
  "skipped": 0,
  "failed": 1,
  "problems": [
    {
      "index": 4,
      "importKey": "garmin:2025-06-13:spo2",
      "status": "failed",
      "code": "UNKNOWN_MARKER",
      "message": "No marker has that id or key. Add it to the markers first."
    }
  ]
}
```

`health.import_results` answers `tests` and `results` that way (a result's problem also gives its `day`), and `days`
with each day's draw id. Each entry is saved on its own, so one that fails takes nothing else with it. A day whose draw
fails fails its results with the same reason. The codes are `INVALID`, `DUPLICATE` (the same key earlier in the day),
`UNKNOWN_MARKER`, `AMBIGUOUS_MARKER`, `CONFLICT` (the key is already used where this can't go),
`SEEN_BY_MORE`, `FORBIDDEN`, `DELETED` (skipped) and `INTERNAL`.
