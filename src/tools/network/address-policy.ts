import { BlockList, isIP } from "node:net";
import type { AddressCategory, AddressClassification } from "./types.js";

const RESERVED_V4_BLOCKLIST = (() => {
  const bl = new BlockList();
  bl.addSubnet("0.0.0.0", 8, "ipv4");
  bl.addSubnet("10.0.0.0", 8, "ipv4");
  bl.addSubnet("100.64.0.0", 10, "ipv4");
  bl.addSubnet("127.0.0.0", 8, "ipv4");
  bl.addSubnet("169.254.0.0", 16, "ipv4");
  bl.addSubnet("172.16.0.0", 12, "ipv4");
  bl.addSubnet("192.0.0.0", 24, "ipv4");
  bl.addSubnet("192.0.2.0", 24, "ipv4");
  bl.addSubnet("192.88.99.0", 24, "ipv4");
  bl.addSubnet("192.168.0.0", 16, "ipv4");
  bl.addSubnet("198.18.0.0", 15, "ipv4");
  bl.addSubnet("198.51.100.0", 24, "ipv4");
  bl.addSubnet("203.0.113.0", 24, "ipv4");
  bl.addSubnet("224.0.0.0", 4, "ipv4");
  bl.addSubnet("240.0.0.0", 4, "ipv4");
  bl.addAddress("255.255.255.255", "ipv4");
  return bl;
})();

/** Parse canonical dotted-decimal IPv4 octets strictly (rejecting hex/octal/short forms). */
export function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function formatIpv4(octets: [number, number, number, number]): string {
  return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`;
}

function classifyIpv4Octets(octets: [number, number, number, number], input: string, mapped?: boolean): AddressClassification {
  const [a, b, c, d] = octets;
  const canonical = formatIpv4(octets);
  const deny = (category: AddressCategory, reason: string): AddressClassification => ({
    input,
    canonicalIp: mapped ? `::ffff:${canonical}` : canonical,
    family: mapped ? 6 : 4,
    ...(mapped ? { mappedIpv4: canonical } : {}),
    allowed: false,
    category,
    reason,
  });

  if (a === 169 && b === 254 && c === 169 && d === 254) {
    return deny("metadata", "Cloud instance metadata endpoint (169.254.169.254) is denied");
  }
  if (a === 169 && b === 254 && c === 170 && d === 2) {
    return deny("metadata", "Cloud task metadata endpoint (169.254.170.2) is denied");
  }
  if (a === 0) return deny("unspecified", "Unspecified 0.0.0.0/8 address range is denied");
  if (a === 127) return deny("loopback", "IPv4 loopback (127.0.0.0/8) is denied");
  if (a === 10) return deny("private", "RFC 1918 private network (10.0.0.0/8) is denied");
  if (a === 172 && b >= 16 && b <= 31) return deny("private", "RFC 1918 private network (172.16.0.0/12) is denied");
  if (a === 192 && b === 168) return deny("private", "RFC 1918 private network (192.168.0.0/16) is denied");
  if (a === 169 && b === 254) return deny("link_local", "Link-local address (169.254.0.0/16) is denied");
  if (a === 100 && b >= 64 && b <= 127) return deny("cgnat", "Carrier-grade NAT (100.64.0.0/10) is denied");
  if (a === 192 && b === 0 && c === 0) return deny("reserved", "IETF protocol assignment block (192.0.0.0/24) is denied");
  if (
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  ) {
    return deny("documentation", "Documentation TEST-NET address block is denied");
  }
  if (a === 192 && b === 88 && c === 99) return deny("reserved", "6to4 relay anycast (192.88.99.0/24) is denied");
  if (a === 198 && (b === 18 || b === 19)) return deny("benchmark", "Benchmark testing network (198.18.0.0/15) is denied");
  if (a >= 224 && a <= 239) return deny("multicast", "Multicast address (224.0.0.0/4) is denied");
  if (a >= 240) return deny("reserved", "Reserved/broadcast address (240.0.0.0/4) is denied");

  if (RESERVED_V4_BLOCKLIST.check(canonical, "ipv4")) {
    return deny("reserved", `Address ${canonical} blocked by reserved subnet list`);
  }

  return {
    input,
    canonicalIp: mapped ? `::ffff:${canonical}` : canonical,
    family: mapped ? 6 : 4,
    ...(mapped ? { mappedIpv4: canonical } : {}),
    allowed: true,
    category: "public",
  };
}

/** Parse any valid IPv6 literal (without surrounding brackets) into 8 16-bit groups. */
export function parseIpv6Groups(raw: string): [number, number, number, number, number, number, number, number] | undefined {
  const cleaned = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (cleaned.length === 0 || cleaned.includes("%")) return undefined;

  const halves = cleaned.split("::");
  if (halves.length > 2) return undefined;

  const parseSegment = (segment: string): number[] | undefined => {
    if (segment.length === 0) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        // Embedded IPv4 only valid at very tail
        if (i !== tokens.length - 1) return undefined;
        const v4 = parseIpv4Octets(tok);
        if (v4 === undefined) return undefined;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return undefined;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseSegment(halves[0]!);
  if (left === undefined) return undefined;

  if (halves.length === 1) {
    if (left.length !== 8) return undefined;
    return [left[0]!, left[1]!, left[2]!, left[3]!, left[4]!, left[5]!, left[6]!, left[7]!];
  }

  const right = parseSegment(halves[1]!);
  if (right === undefined) return undefined;
  const zeroFill = 8 - left.length - right.length;
  if (zeroFill < 1) return undefined;
  const full = [...left, ...Array<number>(zeroFill).fill(0), ...right];
  return [full[0]!, full[1]!, full[2]!, full[3]!, full[4]!, full[5]!, full[6]!, full[7]!];
}

function formatIpv6(groups: readonly number[]): string {
  return groups.map((g) => g.toString(16)).join(":");
}

function classifyIpv6Groups(
  g: [number, number, number, number, number, number, number, number],
  input: string,
): AddressClassification {
  const canonical = formatIpv6(g);
  const deny = (category: AddressCategory, reason: string, mappedIpv4?: string): AddressClassification => ({
    input,
    canonicalIp: canonical,
    family: 6,
    ...(mappedIpv4 === undefined ? {} : { mappedIpv4 }),
    allowed: false,
    category,
    reason,
  });

  // 1. Exact special addresses: :: (unspecified) and ::1 (loopback)
  if (g.every((v) => v === 0)) {
    return deny("unspecified", "IPv6 unspecified address (::) is denied");
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return deny("loopback", "IPv6 loopback address (::1) is denied");
  }

  // 2. IPv4-mapped IPv6 (::ffff:0:0/96) -> always unwrap embedded IPv4 and check against IPv4 policy
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const octets: [number, number, number, number] = [
      (g[6] >> 8) & 0xff,
      g[6] & 0xff,
      (g[7] >> 8) & 0xff,
      g[7] & 0xff,
    ];
    return classifyIpv4Octets(octets, input, true);
  }

  // 3. Deprecated IPv4-compatible IPv6 (::/96) -> unwrap & reject
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const embedded = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    return deny("reserved", `Deprecated IPv4-compatible IPv6 address (::${embedded}) is denied`, embedded);
  }

  // 4. NAT64 prefixes (64:ff9b::/96 and 64:ff9b:1::/48)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const octets: [number, number, number, number] = [
      (g[6] >> 8) & 0xff,
      g[6] & 0xff,
      (g[7] >> 8) & 0xff,
      g[7] & 0xff,
    ];
    const inner = classifyIpv4Octets(octets, input, true);
    if (!inner.allowed) {
      return deny(inner.category, `NAT64 mapped non-public IPv4 (${formatIpv4(octets)}) is denied`, formatIpv4(octets));
    }
    return deny("reserved", "NAT64 prefix (64:ff9b::/96) is restricted", formatIpv4(octets));
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
    return deny("private", "Local-use NAT64 prefix (64:ff9b:1::/48) is denied");
  }

  // 5. Transition mechanisms: 6to4 (2002::/16) and Teredo (2001::/32)
  if (g[0] === 0x2002) {
    const octets: [number, number, number, number] = [
      (g[1] >> 8) & 0xff,
      g[1] & 0xff,
      (g[2] >> 8) & 0xff,
      g[2] & 0xff,
    ];
    const embedded = formatIpv4(octets);
    return deny("reserved", `6to4 transition IPv6 prefix carrying ${embedded} is denied`, embedded);
  }
  if (g[0] === 0x2001 && g[1] === 0) {
    return deny("reserved", "Teredo tunneling IPv6 prefix (2001::/32) is denied");
  }

  // 6. IPv6 Cloud metadata fd00:ec2::254 and Unique Local Addresses fc00::/7
  if ((g[0] & 0xfe00) === 0xfc00) {
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[7] === 0x0254) {
      return deny("metadata", "IPv6 cloud metadata endpoint (fd00:ec2::254) is denied");
    }
    return deny("ula", "IPv6 Unique Local Address (fc00::/7) is denied");
  }

  // 7. Link-local fe80::/10, deprecated site-local fec0::/10, multicast ff00::/8
  if ((g[0] & 0xffc0) === 0xfe80) {
    return deny("link_local", "IPv6 link-local address (fe80::/10) is denied");
  }
  if ((g[0] & 0xffc0) === 0xfec0) {
    return deny("private", "Deprecated IPv6 site-local address (fec0::/10) is denied");
  }
  if ((g[0] & 0xff00) === 0xff00) {
    return deny("multicast", "IPv6 multicast address (ff00::/8) is denied");
  }

  // 8. Discard (100::/64), Benchmarking (2001:2::/48), Documentation (2001:db8::/32, 3fff::/20)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return deny("reserved", "IPv6 discard-only prefix (100::/64) is denied");
  }
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) {
    return deny("benchmark", "IPv6 benchmarking prefix (2001:2::/48) is denied");
  }
  if (g[0] === 0x2001 && g[1] === 0x0db8) {
    return deny("documentation", "IPv6 documentation prefix (2001:db8::/32) is denied");
  }
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) {
    return deny("documentation", "IPv6 documentation prefix (3fff::/20) is denied");
  }

  // 9. Public global unicast unicast IPv6 lies in 2000::/3 (first hextet 0x2000..0x3fff)
  if ((g[0] & 0xe000) !== 0x2000) {
    return deny("reserved", "Non-global IPv6 address range outside 2000::/3 is denied");
  }

  return {
    input,
    canonicalIp: canonical,
    family: 6,
    allowed: true,
    category: "public",
  };
}

/** Normalize and classify an IPv4 or IPv6 literal rigorously against RFC/SSRF boundaries. */
export function classifyIpAddress(rawIp: string): AddressClassification {
  const trimmed = rawIp.trim();
  const unwrapped = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (unwrapped.length === 0 || unwrapped.includes("%")) {
    return {
      input: rawIp,
      canonicalIp: unwrapped,
      family: 0,
      allowed: false,
      category: "invalid",
      reason: unwrapped.includes("%") ? "IPv6 zone identifiers are not permitted" : "Empty IP address",
    };
  }

  const v4 = parseIpv4Octets(unwrapped);
  if (v4 !== undefined) {
    return classifyIpv4Octets(v4, rawIp, false);
  }

  const v6 = parseIpv6Groups(unwrapped);
  if (v6 !== undefined && isIP(unwrapped) === 6) {
    return classifyIpv6Groups(v6, rawIp);
  }

  return {
    input: rawIp,
    canonicalIp: unwrapped,
    family: 0,
    allowed: false,
    category: "invalid",
    reason: `Invalid or non-canonical IP address: "${rawIp}"`,
  };
}

export function isPublicIpAddress(rawIp: string): boolean {
  return classifyIpAddress(rawIp).allowed;
}
