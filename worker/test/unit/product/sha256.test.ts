import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../../src/domain/sha256";

describe("sha256Hex (NIST / reference vectors)", () => {
  it("empty string", () => expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
  it("abc", () => expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
  it("448-bit message", () =>
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"));
  it("multi-block input (1000 x 'a')", () =>
    expect(sha256Hex("a".repeat(1000))).toBe("41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"));
  it("UTF-8 multi-byte incl. surrogate pair", () =>
    expect(sha256Hex("héllo €\u{1F600}")).toBe("5350f147c6ff4293fd01390ef97e6cdb1cf3ad691d5c47f77246262f59dd1003"));
});
