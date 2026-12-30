import * as sql from "./support-sql";

export default function App() {
  return <p>acme workers, {Object.values(sql).length} statements</p>;
}
