import { tableFields, webAddress, localNetworkLiteral } from "../../../../../desktop/desktop/sidepane.mjs";
import { R, rec, recAsync } from "./lib.mjs";

const cells = ["a", 1, true, false, null, undefined, {}, [], 1.5, -0, R("", "é", 600), "😀".repeat(300)];
rec("sidepane", "table", [
  { columns: ["a", "b"], rows: [["1", 2]] }, { columns: [], rows: [] }, { columns: ["a"], rows: [] }, { columns: "a", rows: [] }, { columns: ["a"], rows: "x" }, { columns: ["a"] }, {},
  { columns: Array.from({ length: 12 }, (_, i) => "c" + i), rows: [] }, { columns: Array.from({ length: 13 }, (_, i) => "c" + i), rows: [] },
  { columns: ["a", "b"], rows: [["1"]] }, { columns: ["a", "b"], rows: [["1", "2", "3"]] }, { columns: ["a", "b"], rows: ["x"] }, { columns: ["a"], rows: [[{}]] }, { columns: [null], rows: [] }, { columns: [1, 2.5, true], rows: [[1, 2.5, false]] },
  { columns: [R("", "x", 600)], rows: [[R("", "y", 600)]] }, { columns: ["😀".repeat(300)], rows: [["😀".repeat(300)]] },
  { columns: ["a"], rows: Array.from({ length: 200 }, () => ["x"]) }, { columns: ["a"], rows: Array.from({ length: 201 }, () => ["x"]) },
  { columns: ["a"], rows: [[1e21], [-0], [0.1]] },
], (input) => tableFields(input));

const hosts = {
  "example.com": ["93.184.216.34"], "private.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "192.168.1.1"], "loop.example": ["127.0.0.1"], "loop6.example": ["::1"], "mapped.example": ["::ffff:127.0.0.1"], "mappedpriv.example": ["::ffff:10.0.0.1"], "empty.example": [], "v6.example": ["2606:4700::1111"], "ula.example": ["fd00::1"],
};
const resolve = async (host) => {
  if (!(host in hosts)) throw new Error("ENOTFOUND");
  return hosts[host].map((address) => ({ address }));
};
await recAsync("sidepane", "web", [
  "https://example.com", " https://example.com/a b ", "http://example.com:8080/x?y=1#z", "ftp://example.com", "javascript:alert(1)", "example.com", "", null, undefined, 5, "https://user@example.com", "https://:pw@example.com", "https://u:p@example.com",
  "http://localhost:3000/", "http://LOCALHOST/", "http://app.localhost/", "http://localhost.evil.com/", "http://127.0.0.1:8080/", "http://127.1/", "http://2130706433/", "http://[::1]:3000/", "http://[::ffff:127.0.0.1]/", "http://10.0.0.1/", "http://192.168.1.1/", "http://169.254.169.254/latest", "http://[fd00::1]/", "http://[fe80::1]/", "http://0.0.0.0/", "http://8.8.8.8/", "http://[2606:4700::1111]/",
  "https://private.example", "https://mixed.example", "https://loop.example", "https://loop6.example", "https://mapped.example", "https://mappedpriv.example", "https://empty.example", "https://v6.example", "https://ula.example", "https://nothere.example", "https://" + "a".repeat(30) + ".example/" + "p".repeat(1990), R("https://example.com/", "p", 1990), R("https://example.com/", "p", 1981),
  "https://EXAMPLE.com/Path", "https://example.com:443/", "http://example.com:80/", "https://example.com/é", "https://exämple.com/",
], (value) => webAddress(value, resolve));
rec("sidepane", "literal", ["127.0.0.1", "10.0.0.1", "[::1]", "[fd00::1]", "fd00::1", "example.com", "8.8.8.8", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "192.168.0.1", "", null, undefined, "localhost"], (host) => localNetworkLiteral(host));
rec("sidepane", "hosts", [0], () => hosts);
