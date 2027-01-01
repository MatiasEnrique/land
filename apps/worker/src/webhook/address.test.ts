import { expect, it } from "vitest";
import { parseAddress } from "./address";

const REMOTE = "https://land.ciber.ar";
const LOCAL = "http://localhost:4321";

it.each([
  "https://hooks.example.com/a/b?key=c",
  "https://hooks.example.com:443/",
  "https://HOOKS.example.com/Ruta",
  "https://münchen.example/",
])("accepts the public address %s", (value) => {
  expect(parseAddress(value, REMOTE)?.href).toBe(new URL(value).href);
});

it.each([
  ["nothing", ""],
  ["text", "hooks.example.com"],
  ["another protocol", "http://hooks.example.com/"],
  ["a file", "file:///etc/passwd"],
  ["another port", "https://hooks.example.com:8443/"],
  ["a user", "https://ana@hooks.example.com/"],
  ["a password", "https://:clave@hooks.example.com/"],
  ["an IPv4", "https://10.0.0.1/"],
  ["an IPv4 in one number", "https://2130706433/"],
  ["an IPv4 in hexadecimal", "https://0x7f.1/"],
  ["an IPv6", "https://[::1]/"],
  ["a name without a domain", "https://intranet/"],
  ["a name with a final dot", "https://land.ciber.ar./"],
  ["this machine", "https://localhost/"],
  ["a local port", "http://localhost:8080/"],
  ["Land itself", "https://LAND.ciber.ar/mcp"],
  ["a long address", `https://hooks.example.com/${"a".repeat(2048)}`],
])("rejects %s", (_name, value) => {
  expect(parseAddress(value, REMOTE)).toBeNull();
});

it("lets a local installation call its own machine, but not itself", () => {
  expect(parseAddress("http://localhost:8080/aviso", LOCAL)?.port).toBe("8080");
  expect(parseAddress("https://hooks.example.com/", LOCAL)).not.toBeNull();
  for (const value of ["http://localhost:4321/mcp", "http://127.0.0.1:8080/", "http://red/"]) {
    expect(parseAddress(value, LOCAL)).toBeNull();
  }
});
