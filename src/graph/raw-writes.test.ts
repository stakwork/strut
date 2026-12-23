/**
 * RAW WRITES NAME THEIR TYPES (./raw-writes.ts `readRawWrite`): what a step
 * strut does not ship may write in its own Cypher, on each engine. The graph
 * that holds a step to it is tested in src/packages/private-domains.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readRawWrite } from "./raw-writes.js";

const runs = (cypher: string, kind: "neo4j" | "ladybug" = "neo4j") => {
  const v = readRawWrite(cypher, kind);
  assert.equal(v.refused, undefined, `${cypher}\n  → ${v.refused}`);
  return v.types;
};
const refused = (cypher: string, why: RegExp, kind: "neo4j" | "ladybug" = "neo4j") => {
  const v = readRawWrite(cypher, kind);
  assert.ok(v.refused, `${cypher}\n  → ran`);
  assert.match(v.refused!, why, cypher);
};

describe("a raw write names the type of every node it changes", () => {
  it("a read runs whatever it matches, and a word in a string, a property or a backtick is no write", () => {
    assert.deepEqual(runs("MATCH (n) RETURN count(n)"), []);
    runs("MATCH (n) WHERE n.name = 'DETACH DELETE everything' RETURN n.set, n.`delete`, {create: 1}");
    runs("MATCH (n) // SET n.x = 1\nRETURN n /* DELETE n */");
    runs("CALL db.index.fulltext.queryNodes('names', $q) YIELD node RETURN node");
  });

  it("a write on typed patterns runs, and says the types it names", () => {
    assert.deepEqual(runs("MATCH (n:Initiative {status: 'old'}) DETACH DELETE n"), ["Initiative"]);
    runs("MATCH (n:Initiative) WHERE n.updated_at < $t SET n.status = 'stale', n.seen = true");
    runs("MATCH (n:`Initiative`) REMOVE n.note");
    assert.deepEqual(runs("CREATE (n:Feature {name: $name})"), ["Feature"]);
    runs("MERGE (n:Feature {name: $name}) ON CREATE SET n.made = timestamp() ON MATCH SET n.seen = timestamp()");
    runs("MATCH (a:Feature {name: $a}), (b:Initiative {name: $b}) MERGE (a)-[:PART_OF]->(b)");
    runs("MATCH (a:Feature) WITH a MATCH (a)-[r:PART_OF]->(b:Initiative) DELETE r");
    runs("MATCH (a:Feature) WITH a AS f, 1 AS one SET f.x = one");
    runs("MATCH (a:Feature) WITH * MATCH (b:Feature) SET a.x = 1, b.x = 2");
    runs("UNWIND $rows AS row MERGE (n:DevOpsResource {id: row.id}) SET n += row.props");
    runs("MATCH (n:Node:Data_Bank:Initiative) SET n.x = 1");
    runs("CALL { MATCH (n:Initiative) DETACH DELETE n } IN TRANSACTIONS OF 100 ROWS");
    runs("MATCH (n:Initiative) SET n.x = 1; MATCH (m:Feature) SET m.y = 2");
    // STARTS WITH and ENDS WITH compare strings; they are no WITH clause.
    runs("MATCH (n:DevOpsDnsRecord) WHERE n.name ENDS WITH ('.' + n.zone) OR n.id STARTS WITH $p DETACH DELETE n");
    // A list of typed nodes, unwound or walked, binds typed nodes.
    runs("UNWIND $hits AS h MATCH (p:SoftwareComponent) WHERE p.id IN h.ids WITH h, collect(p) AS ps MERGE (f:Finding {key: h.key}) WITH f, ps UNWIND ps AS p MERGE (f)-[:AFFECTS]->(p)");
    runs("MATCH (p:SoftwareComponent) WITH collect(DISTINCT p) AS ps FOREACH (x IN ps | SET x.seen = true)");
  });

  it("a relationship is written when one of its ends names its type", () => {
    runs("MATCH (r:DevOpsRule {id: $id}) OPTIONAL MATCH (r)-[o:FROM]->() DELETE o");
    runs("MATCH ()<-[o:FROM]-(r:DevOpsRule) SET o.at = 1");
    refused("MATCH ()-[r]->() DELETE r", /DELETE r — neither end of the relationship r names its node type/);
    refused("MATCH (a)-[r:LINKS]-(b) SET r.w = 1", /neither end/);
  });

  it("a node no pattern names the type of is never deleted, set, made or linked", () => {
    refused("MATCH (n) DETACH DELETE n", /DETACH DELETE n — n is not matched by a pattern that names its node type — write \(n:Type\)/);
    refused("MATCH (n) WHERE n.updated_at < $t DETACH DELETE n", /DETACH DELETE n/);
    refused("MATCH (n) WHERE n:Initiative DETACH DELETE n", /DETACH DELETE n/);
    refused("MATCH (n:Node) DETACH DELETE n", /DETACH DELETE n/);
    refused("MATCH (n:Domain_stakwork) SET n.x = 1", /SET n/);
    refused("MATCH (n {ref_id: $id}) SET n.x = 1", /changed through ctx\.services\.graph\.nodes/);
    refused("MATCH (a:Feature)--(b) DETACH DELETE b", /DETACH DELETE b/);
    refused("MATCH (a:Feature)-[*1..3]-(b) SET b.x = 1", /SET b/);
    refused("CREATE (n {name: 'x'})", /the node n a CREATE or MERGE makes or links names no type/);
    refused("MATCH (a:Feature), (b) WHERE b.ref_id = $id CREATE (a)-[:R]->(b)", /the node b a CREATE or MERGE/);
    refused("MERGE (n {key: $k}) SET n.x = 1", /the node n a CREATE or MERGE/);
    refused("MATCH (a:Feature) MERGE (a)-[:R]->(b)", /the node b/);
  });

  it("what it cannot follow it refuses: a renamed value, a path, a list, a variable a later part rebinds", () => {
    refused("MATCH (a:Feature) WITH a.ref AS r MATCH (n {ref_id: r}) DELETE n", /DELETE n/);
    refused("MATCH (a:Feature) WITH 1 AS one MATCH (a) DETACH DELETE a", /DETACH DELETE a/);
    refused("MATCH p = (a:Feature)-[*]-(b:Feature) DETACH DELETE p", /DETACH DELETE p/);
    refused("MATCH p = (a:Feature)-[*]-(b:Feature) FOREACH (x IN nodes(p) | SET x.y = 1)", /SET x/);
    refused("MATCH (a:Feature) UNWIND [a] AS a SET a.x = 1", /SET a/);
    refused("MATCH (a:Feature)--(b) WITH collect(b) AS bs UNWIND bs AS b DETACH DELETE b", /DETACH DELETE b/);
    refused("MATCH (a:Feature) WITH collect(a) + $more AS xs UNWIND xs AS x SET x.y = 1", /SET x/);
    refused("MATCH (n:Feature) DELETE head(collect(n))", /delete variables bound by a typed pattern/);
    refused("MATCH (n:Feature) RETURN n UNION MATCH (n) DETACH DELETE n", /DETACH DELETE n/);
    refused("MATCH (n:Feature) CALL { MATCH (n) DETACH DELETE n }", /DETACH DELETE n/);
    refused("MATCH (n:Feature) SET n:$($label)", /a label that is not written out/);
  });

  it("refuses a label expression, a procedure, apoc and a schema or admin statement, but a Neo4j index or constraint", () => {
    refused("MATCH (n:Feature|Initiative) DELETE n", /label expression/);
    refused("MATCH (n:!Feature) DELETE n", /label expression/);
    refused("MATCH (n:%) DELETE n", /label expression/);
    refused("CALL apoc.periodic.iterate('MATCH (n) RETURN n', 'DETACH DELETE n', {})", /a procedure call \(CALL apoc\.periodic\.iterate\)/);
    refused("MATCH (n) CALL db.create.setNodeVectorProperty(n, 'embedding', $v)", /a procedure call \(CALL db\.create\.setNodeVectorProperty\)/);
    refused("MATCH (n:Feature) SET n.id = apoc.create.uuid()", /apoc in a write/);
    refused("DROP DATABASE neo4j", /schema or admin statement/);
    refused("CREATE USER bob SET PASSWORD 'x'", /schema or admin statement/);
    refused("LOAD CSV FROM 'file:///x.csv' AS row CREATE (n:Feature {name: row[0]})", /LOAD is strut's own/);
    assert.deepEqual(runs("CREATE INDEX feature_name IF NOT EXISTS FOR (n:Feature) ON (n.name)"), ["Feature"]);
    runs("CREATE CONSTRAINT feature_key IF NOT EXISTS FOR (n:Feature) REQUIRE n.key IS UNIQUE");
    runs("DROP INDEX feature_name IF EXISTS");
    runs("DROP CONSTRAINT feature_key");
  });

  it("on a LadybugDB file a node's type is its node_type in the pattern, and every schema statement is strut's own", () => {
    assert.deepEqual(runs("MATCH (n:Node {node_type: 'Initiative', namespace: $ns}) SET n.status = 'old'", "ladybug"), ["Initiative"]);
    runs("CREATE (n:Node {node_type: 'Feature', ref_id: $id})", "ladybug");
    runs("MATCH (a:Node {node_type: 'Feature'})-[r:PART_OF]->(b:Node) DELETE r", "ladybug");
    refused("MATCH (n:Node) WHERE n.node_type = 'Initiative' DETACH DELETE n", /write \(n:Node \{node_type: 'Type'\}\)/, "ladybug");
    refused("MATCH (n:Node) WHERE n.node_type IN $types DETACH DELETE n", /DETACH DELETE n/, "ladybug");
    refused("MATCH (n:Node {node_type: $t}) SET n.x = 1", /SET n/, "ladybug");
    refused("MATCH (n:Initiative) SET n.x = 1", /SET n/, "ladybug");
    refused("DROP TABLE Node", /schema or admin statement/, "ladybug");
    refused("CREATE NODE TABLE Mine(id STRING PRIMARY KEY)", /schema or admin statement/, "ladybug");
    refused("CREATE INDEX x FOR (n:Feature) ON (n.name)", /schema or admin statement/, "ladybug");
    refused("ALTER TABLE Node ADD x STRING", /schema or admin statement/, "ladybug");
    refused("CALL CREATE_FTS_INDEX('Node', 'names', ['name'])", /a procedure call/, "ladybug");
    refused("COPY Node FROM 'x.csv'", /schema or admin statement/, "ladybug");
  });
});
