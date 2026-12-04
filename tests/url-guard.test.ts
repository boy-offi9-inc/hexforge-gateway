import { describe, expect, it } from "vitest";
import { assertPublicHttpUrl } from "../src/utils/url-guard.js";

// DNS resolution is injected so these tests never touch the network: the
// "resolve" fake pretends the host resolved to the listed addresses.
const resolvingTo = (...addresses: string[]) => async () => addresses;

describe("assertPublicHttpUrl", () => {
  it("accepts http(s) URLs whose host resolves to a public address", async () => {
    const url = "https://example.com/mcp";
    await expect(
      assertPublicHttpUrl(url, { resolve: resolvingTo("93.184.216.34") }),
    ).resolves.toBe(url);
    await expect(
      assertPublicHttpUrl("http://example.com:8787/mcp", {
        resolve: resolvingTo("2606:2800:220:1:248:1893:25c8:1946"),
      }),
    ).resolves.toBe("http://example.com:8787/mcp");
  });

  it("accepts public IP literals without resolving DNS", async () => {
    await expect(
      assertPublicHttpUrl("https://93.184.216.34/mcp", { resolve: resolvingTo("1.2.3.4") }),
    ).resolves.toBe("https://93.184.216.34/mcp");
  });

  it("refuses non-http schemes", async () => {
    await expect(assertPublicHttpUrl("ftp://example.com", { resolve: resolvingTo("1.2.3.4") }))
      .rejects.toThrow(/only http: and https:/);
    await expect(assertPublicHttpUrl("file:///etc/passwd")).rejects.toThrow(/only http:/);
  });

  it("refuses loopback, private, link-local and CGNAT IPv4 targets", async () => {
    const urls = [
      "http://127.0.0.1:8787/mcp",
      "http://10.1.2.3/mcp",
      "http://172.16.0.9/mcp",
      "http://172.31.255.255/mcp",
      "http://192.168.1.1/mcp",
      "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/mcp",
      "http://0.0.0.0/mcp",
    ];
    for (const url of urls) {
      await expect(assertPublicHttpUrl(url)).rejects.toThrow(/non-public/);
    }
  });

  it("refuses private targets reached via DNS", async () => {
    await expect(
      assertPublicHttpUrl("http://rebind.example.com/mcp", {
        resolve: resolvingTo("192.168.0.44"),
      }),
    ).rejects.toThrow(/resolves to a non-public address \(192\.168\.0\.44\)/);
  });

  it("checks every resolved address, not just the first", async () => {
    await expect(
      assertPublicHttpUrl("http://multi.example.com/mcp", {
        resolve: resolvingTo("93.184.216.34", "10.0.0.7"),
      }),
    ).rejects.toThrow(/non-public/);
  });

  it("refuses IPv6 loopback, unique-local and link-local targets", async () => {
    for (const host of ["::1", "fd00::1", "fe80::1", "::ffff:10.0.0.5"]) {
      await expect(assertPublicHttpUrl(`http://[${host}]/mcp`)).rejects.toThrow(/non-public/);
    }
  });

  it("refuses hostnames that fail to resolve", async () => {
    await expect(
      assertPublicHttpUrl("http://nope.example.com/mcp", {
        resolve: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toThrow(/DNS resolution failed/);
    await expect(
      assertPublicHttpUrl("http://empty.example.com/mcp", { resolve: resolvingTo() }),
    ).rejects.toThrow(/resolved to no addresses/);
  });

  it("allows explicitly allowlisted hostnames through to private addresses", async () => {
    await expect(
      assertPublicHttpUrl("http://127.0.0.1:8787/mcp", { allowedHosts: ["127.0.0.1"] }),
    ).resolves.toBe("http://127.0.0.1:8787/mcp");
    // ...but only for the allowlisted name, case-insensitively.
    await expect(
      assertPublicHttpUrl("http://localhost:8787/mcp", { allowedHosts: ["LOCALHOST"] }),
    ).resolves.toBe("http://localhost:8787/mcp");
    await expect(
      assertPublicHttpUrl("http://127.0.0.1:8787/mcp", { allowedHosts: ["other.host"] }),
    ).rejects.toThrow(/non-public/);
  });

  it("refuses invalid URLs", async () => {
    await expect(assertPublicHttpUrl("not a url")).rejects.toThrow(/invalid URL/);
  });
});
