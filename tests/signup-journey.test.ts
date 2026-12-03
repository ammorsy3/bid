// Pure pieces of the phone-first sign-up journey: reading phone numbers, social
// links, CR/VAT, placeholder emails, the website reader, and the address guard
// that keeps the website reader off internal networks.

import { describe, it, expect } from "vitest";
import {
  normalizeSaudiMobile,
  formatSaudiMobile,
  toWesternDigits,
  parseSocialHandle,
  isValidSaudiVat,
  isValidCr,
  placeholderEmailFor,
  isPlaceholderEmail,
} from "../shared/signup";
import { isPrivateAddress, normalizeWebsite, readCompanyPage } from "../server/lib/company-enrich";
import { registerUserSchema } from "../shared/schema";

describe("normalizeSaudiMobile", () => {
  it.each([
    ["0512345678", "+966512345678"],
    ["512345678", "+966512345678"],
    ["+966 51 234 5678", "+966512345678"],
    ["00966512345678", "+966512345678"],
    ["966-51-234-5678", "+966512345678"],
    ["٠٥١٢٣٤٥٦٧٨", "+966512345678"],
    ["(05) 1234 5678", "+966512345678"],
  ])("reads %s", (input, out) => expect(normalizeSaudiMobile(input)).toBe(out));

  it.each(["", "0412345678", "05123", "051234567890", "+971512345678", "abc", null, 5])("refuses %s", (input) => {
    expect(normalizeSaudiMobile(input as any)).toBeNull();
  });

  it("formats for display", () => {
    expect(formatSaudiMobile("+966512345678")).toBe("+966 51 234 5678");
  });
});

describe("toWesternDigits", () => {
  it("converts Arabic-Indic and Persian digits", () => {
    expect(toWesternDigits("٧٠١٢ ۳۴۵")).toBe("7012 345");
  });
});

describe("parseSocialHandle", () => {
  it.each([
    ["alufuq", "alufuq"],
    ["linkedin.com/company/alufuq", "alufuq"],
    ["https://www.linkedin.com/company/alufuq/about/?viewAsMember=true", "alufuq"],
    ["https://sa.linkedin.com/company/al-ufuq-co", "al-ufuq-co"], // links copied in Saudi
    ["https://www.linkedin.com/in/someone", null], // a personal profile is not a company page
    ["linkedin.com/feed", null],
  ])("linkedin %s", (input, out) => expect(parseSocialHandle("linkedin", input)).toBe(out));

  it.each([
    ["alufuq", "alufuq"],
    ["@alufuq", "alufuq"],
    ["https://x.com/alufuq?s=21", "alufuq"],
    ["https://twitter.com/alufuq", "alufuq"],
    ["x.com/@alufuq", "alufuq"],
    ["https://x.com/intent/tweet?text=hi", null],
    ["https://x.com/home", null],
    ["", null],
  ])("x %s", (input, out) => expect(parseSocialHandle("x", input)).toBe(out));
});

describe("CR and VAT", () => {
  it("checks a CR is 10 digits", () => {
    expect(isValidCr("7012345678")).toBe(true);
    expect(isValidCr("701234567")).toBe(false);
  });
  it("checks a VAT number is 15 digits starting and ending with 3", () => {
    expect(isValidSaudiVat("300012345600003")).toBe(true);
    expect(isValidSaudiVat("100012345600003")).toBe(false);
    expect(isValidSaudiVat("30001234560003")).toBe(false);
  });
});

describe("placeholder email", () => {
  it("is recognised and undeliverable", () => {
    const e = placeholderEmailFor("abc");
    expect(e.endsWith(".invalid")).toBe(true);
    expect(isPlaceholderEmail(e)).toBe(true);
    expect(isPlaceholderEmail("name@company.sa")).toBe(false);
  });
});

describe("registerUserSchema (old password sign-up)", () => {
  it("drops security fields a caller tries to set", () => {
    const parsed = registerUserSchema.parse({
      email: "a@b.co",
      name: "A",
      password: "password123",
      otpVerified: true,
      emailVerified: true,
      isAdmin: true,
      loginPhone: "+966512345678",
    } as any);
    expect(parsed).not.toHaveProperty("otpVerified");
    expect(parsed).not.toHaveProperty("emailVerified");
    expect(parsed).not.toHaveProperty("isAdmin");
    expect(parsed).not.toHaveProperty("loginPhone");
  });
});

describe("website reader guards", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"])(
    "blocks %s", (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(["8.8.8.8", "185.199.108.153", "2606:4700::6810:84e5"])("allows %s", (ip) => expect(isPrivateAddress(ip)).toBe(false));

  it("normalises a typed website", () => {
    expect(normalizeWebsite("company.sa")?.toString()).toBe("https://company.sa/");
    expect(normalizeWebsite("http://www.company.sa/ar")?.hostname).toBe("www.company.sa");
  });
  it.each(["localhost", "http://127.0.0.1", "ftp://company.sa", "https://company.sa:8080", "https://user:pw@company.sa", "intranet", "https://db.internal"])(
    "refuses %s", (raw) => expect(normalizeWebsite(raw)).toBeNull(),
  );
});

describe("readCompanyPage", () => {
  const html = `<!doctype html><html><head>
    <title>Al Ufuq Contracting | Home</title>
    <meta property="og:site_name" content="Al Ufuq Contracting">
    <meta name="description" content="General contracting &amp; building maintenance in Riyadh.">
    <link rel="icon" href="/favicon-32.png" sizes="32x32">
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">
    </head><body>
    <a href="https://www.linkedin.com/company/alufuq/">LinkedIn</a>
    <a href="https://twitter.com/intent/tweet?text=x">share</a>
    <a href="https://x.com/alufuq">X</a>
    </body></html>`;
  const r = readCompanyPage(html, new URL("https://alufuq.sa/"));

  it("finds the name and description", () => {
    expect(r.name).toBe("Al Ufuq Contracting");
    expect(r.description).toBe("General contracting & building maintenance in Riyadh.");
  });
  it("prefers the touch icon as the logo", () => {
    expect(r.logoCandidates[0]).toBe("https://alufuq.sa/apple-touch-icon.png");
  });
  it("takes social accounts only from real links, skipping share links", () => {
    expect(r.linkedin).toBe("alufuq");
    expect(r.x).toBe("alufuq");
  });
  it("returns nothing for socials when the page has none", () => {
    const bare = readCompanyPage("<title>Shop</title>", new URL("https://shop.sa/"));
    expect(bare.linkedin).toBeNull();
    expect(bare.x).toBeNull();
    expect(bare.name).toBe("Shop");
  });
});
