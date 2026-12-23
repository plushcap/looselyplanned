# Importing health records from Coralbase

Health records kept in Coralbase's `health_*` tables can be brought into Loosely Planned once, with every draw, result,
marker, medicine, eye prescription, note and attached file. The import keeps Coralbase's ids, so running it again adds
only what is new and changes nothing already here.

## 1. Export from Coralbase

Make a folder with one JSON file per table, named for the table, each an array of its rows (Coralbase's own export
envelope, `{ "content": "<json>" }`, is read too):

```text
core_person.json             health_medication.json             health_biomarker_target.json
health_provider.json         health_medication_ingredient.json  health_medication_course.json
health_loinc.json            health_test.json                   health_vision_prescription.json
health_biomarker.json        health_result.json                 health_note.json
                                                                health_document.json
```

Put the files that `health_document` rows point to in `files/`, each named by its Coralbase file id (an extension is
allowed). Then add `mapping.json`, which says who each Coralbase person is here:

```json
{
  "people": { "alex": "Alex", "sam": "Sam" },
  "contacts": { "dr-rivera": "rivera-maria" }
}
```

`people` maps each Coralbase person key to a member's name. `contacts` is optional: it names a contact that already is
that lab, clinic or doctor, which has to be a shared one. Any provider it doesn't name gets a new contact, tagged `medical`: a doctor as a person
(with "Dr." and a job at their practice), anything else as an organization.

## 2. Try it, then run it

Copy the folder into the app's container and run the import as the Owner. `--dry-run` reports what it would add, and
keeps nothing:

```bash
docker compose cp ./coralbase-export app:/tmp/coralbase-export
docker compose exec app node server/dist/scripts/import-coralbase-health.js /tmp/coralbase-export --dry-run
docker compose exec app node server/dist/scripts/import-coralbase-health.js /tmp/coralbase-export
docker compose exec app rm -r /tmp/coralbase-export
```

`--as <member name>` runs it as someone else, who keeps only what they may. It answers with what it added, what it
already had, the contacts it made and any rows it couldn't use. Everything is one transaction: a problem leaves the
household as it was.
