# Materials Data Hub

A small full-stack application for managing engineering materials data: a catalog of materials with their
properties, the designations that are equivalent across standards, an audited editing workflow, and a calculation
service that derives mechanical properties from a tensile test.

It is a learning project built to work through the problems a materials data platform has to solve. The values in
the seed data are typical handbook figures for demonstration. They are not design data.

![An editor viewing AISI 304: properties, a temperature curve, equivalent designations and the change history](docs/screenshot.png)

```mermaid
flowchart LR
    Browser["React + TypeScript<br/>web/"] -->|REST, bearer token| API["Node.js + Fastify<br/>api/"]
    API -->|AQL: documents, graph traversal| DB[(ArangoDB)]
    API -->|stress-strain curve| Compute["Python + NumPy<br/>compute/"]
    Issuer["OpenID Connect issuer"] -. discovery and signing keys .-> API
```

## What it does

- **Catalog.** Search by name, filter by category and by a density range. The density filter is answered from a
  persistent index, and a test asserts that the query plan uses it.
- **Equivalent designations.** AISI 304, EN 1.4301, JIS SUS304 and UNS S30400 are the same steel under four
  standards. Each designation is a document, each known equivalence is an edge, and a graph traversal finds every
  designation within three links. SUS304 and S30400 are never linked directly, but the traversal connects them.
- **Editing with a version check.** Every edit sends the version the editor loaded in an `If-Match` header. If
  someone else saved in between, the API answers `412` and nothing is written.
- **Change history.** The property update and its history record are written by one AQL statement, so there is
  never an edit without a record or a record without an edit.
- **Tensile test analysis.** An editor uploads a stress-strain curve as CSV. The API validates it, sends it to the
  Python service, and saves the Young's modulus, the 0.2% offset yield strength and the ultimate tensile strength
  with the source "tensile test".
- **Roles.** Viewers read, editors change properties and links, admins add materials. The API verifies OpenID
  Connect access tokens against the issuer's published signing keys.

## Run it

You need Docker, Node.js 24 or later, and Python 3.11 or later.

```bash
docker compose up -d                 # ArangoDB on 127.0.0.1:8529

cd compute
python -m venv .venv
.venv/bin/pip install -r requirements.txt        # Windows: .venv\Scripts\pip
.venv/bin/uvicorn main:app --port 8000           # Windows: .venv\Scripts\uvicorn

cd api
npm install
npm run dev:issuer                   # development token issuer on 127.0.0.1:3001
npm run dev                          # API on 127.0.0.1:3000, seeds the catalog

cd web
npm install
npm run dev                          # http://localhost:5173
```

Pick a role in the top right corner. As an editor, open AA 6061-T6 and upload `samples/tensile-6061-t6.csv`.

## Tests

```bash
cd api && npm test                   # 8 tests against a real ArangoDB (uses the materials_test database)
cd compute && .venv/bin/pytest       # 9 tests
cd web && npm run build              # type check and production build
```

The API tests run the real token path: they start an issuer, and check that a missing token, an expired token, a
token signed by a different issuer and a token without a role are all refused.

## API

| Method and path | Role | Purpose |
| --- | --- | --- |
| `GET /api/session` | viewer | Current user, property definitions, categories |
| `GET /api/materials?q=&category=&minDensity=&maxDensity=` | viewer | Search and filter the catalog |
| `GET /api/materials/:key` | viewer | A material, its equivalents and its change history |
| `POST /api/materials` | admin | Add a material |
| `PUT /api/materials/:key/properties/:name` | editor | Set a property; needs `If-Match` |
| `POST /api/materials/:key/equivalents` | editor | Link an equivalent designation |
| `POST /api/materials/:key/tensile-test` | editor | Analyse a CSV curve and save the result; needs `If-Match` |

## Data model

One ArangoDB database with three collections.

`materials` holds one document per designation. Properties and curves are embedded, because they are read and
written together:

```json
{
  "_key": "aisi-304",
  "designation": "AISI 304",
  "standard": "AISI",
  "name": "Austenitic stainless steel, annealed",
  "category": "Stainless steel",
  "properties": {
    "density": { "value": 8000, "unit": "kg/m³", "source": "handbook" },
    "yield_strength": { "value": 215, "unit": "MPa", "source": "handbook" }
  },
  "curves": {
    "youngs_modulus": { "x": "Temperature", "xUnit": "°C", "unit": "GPa", "points": [[20, 193], [100, 189]] }
  }
}
```

`equivalent_to` is an edge collection with one edge per known equivalence. The edge key is the two material keys in
sorted order, so the same pair cannot be linked twice in either direction.

`changes` holds one record per property edit: the material, the property, the old and new value, who made the edit
and when.

Indexes: `materials.category`, `materials.properties.density.value` (sparse) and `changes.(material, at)`.

The equivalents query walks the edges in both directions, breadth first, and reports how far away each result is:

```aql
FOR v, e, p IN 1..3 ANY @material equivalent_to
  OPTIONS { order: "bfs", uniqueVertices: "global" }
  RETURN { designation: v.designation, standard: v.standard, hops: LENGTH(p.edges) }
```

## Design notes

**Why ArangoDB: a document and graph database.** A material is naturally one document: its properties and curves are read
and written together. Equivalence between designations is naturally a graph: it is many-to-many, it is recorded
piece by piece, and the useful question ("what else is this the same as?") is a traversal. ArangoDB stores both
in one database and queries both with AQL.

**Units are not typed by users.** Each property has one unit, defined once in `api/src/db.ts`. A request carries a
number, and the API attaches the unit, so two editors cannot store the same property in different units.

**Tensile analysis.** `compute/tensile.py` fits the elastic line on the start of the curve, from 2% of the peak
stress up to a ceiling. It lowers the ceiling step by step and accepts the fit once a narrower window changes the
slope by less than 1%. The yield strength is where the curve crosses that line shifted by 0.2% strain. On synthetic
Ramberg-Osgood curves the modulus comes back within 2% and the yield strength within 1%, including for rounded
curves such as annealed stainless steel. If the start of the curve never settles into a straight line, the service
refuses the curve instead of returning a number it cannot stand behind.

**Token verification.** The API reads the issuer's discovery document, fetches its signing keys, and checks the
signature, issuer, audience and expiry of each token with the `jose` library. Roles come from the
`realm_access.roles` claim, the shape Keycloak uses. Set `OIDC_ISSUER` (and `OIDC_AUDIENCE` if it is not
`materials-api`) to use a real identity provider.

## Limits

- The development issuer gives a token to anyone who asks. It exists so the project runs without an identity
  provider. The browser sign-in flow against a real provider (authorization code with PKCE) is not implemented.
- The API connects to ArangoDB as `root` and listens on 127.0.0.1. A deployment needs a database user with access
  to one database, and a configurable host.
- Text search is a substring scan. A larger catalog should use an ArangoSearch view.
- The tensile analysis expects strain as a ratio (mm/mm, not percent), stress in MPa, and enough clean points in
  the elastic part of the curve. It does not correct a slack region at the start of the test.
- Docker Compose starts only the database. The three services run from source.
- The equivalences in the seed data are common cross-references between standards. Equivalent grades are close,
  not identical, and the standards themselves decide what may be substituted.

## License

MIT
