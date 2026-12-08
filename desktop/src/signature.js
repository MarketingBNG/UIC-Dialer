// Checks that a downloaded update was signed with the company certificate before it is installed.
//
// electron-updater's own check was switched off (package.json win.verifyUpdateCodeSignature=false): it accepts only
// a signature Windows fully trusts, and laptops that never ran signing/Install-UIC-Certificate.cmd do not trust the
// self-signed certificate, so their updates would stop. This check instead compares the signer's thumbprint, which
// works whether or not the laptop trusts the certificate. Any installer not signed with it (unsigned, altered after
// signing, signed by someone else) is refused.
//
// Also run by CI before a release is published: `node src/signature.js <installer.exe>` exits 1 unless the file is
// signed with the company certificate, so an unsigned build can never reach the laptops (they would refuse it).
"use strict";

const { execFile } = require("node:child_process");

/** The "USA India CFO" code-signing certificate (valid to 2036-11-26). Add the new one here before renewing it. */
const TRUSTED_THUMBPRINTS = ["541D231E42B662071DC80024E4902043767496EE"];

// System.Management.Automation.SignatureStatus. UnknownError is what an intact signature from a root the laptop does
// not trust reports; a changed file reports HashMismatch, an unsigned one NotSigned, whatever the trust.
const VALID = 0;
const UNKNOWN_ERROR = 1;

/**
 * Pure part: null when [sig] is an intact signature by the company certificate, otherwise why it is refused.
 * @param {{ Status?: number, Thumbprint?: string | null } | null | undefined} sig
 */
function judge(sig) {
  if (!sig || typeof sig.Status !== "number") return "no signature information";
  if (sig.Status !== VALID && sig.Status !== UNKNOWN_ERROR) return `signature status ${sig.Status} (not signed, or changed after signing)`;
  const thumb = String(sig.Thumbprint ?? "").toUpperCase();
  if (!TRUSTED_THUMBPRINTS.includes(thumb)) return `signed by another certificate (${thumb || "none"})`;
  return null;
}

/**
 * Reads the file's Authenticode signature with Windows PowerShell.
 * @returns {Promise<{ Status: number, Thumbprint: string | null }>} rejects when PowerShell cannot answer
 */
function readSignature(file) {
  const literal = file.replace(/'/g, "''"); // single-quoted PowerShell string: no expansion, '' is a quote
  const script =
    `$s = Get-AuthenticodeSignature -LiteralPath '${literal}'; ` +
    `@{ Status = [int]$s.Status; Thumbprint = $(if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint } else { $null }) } | ConvertTo-Json -Compress`;
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { timeout: 20_000, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          resolve(JSON.parse(String(stdout).trim()));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

/**
 * For electron-updater: resolves null to install, or a reason to refuse. When PowerShell itself cannot run (blocked
 * by policy, timed out) the update is allowed, as electron-updater's own check does: a laptop must never be stuck
 * without updates because of a local PowerShell problem.
 */
async function verifyInstaller(file, log = () => {}) {
  let sig;
  try {
    sig = await readSignature(file);
  } catch (e) {
    log(`update signature not checked (PowerShell: ${e?.message ?? e}); installing`);
    return null;
  }
  const why = judge(sig);
  if (why) log(`update refused: ${why}`);
  return why;
}

module.exports = { TRUSTED_THUMBPRINTS, judge, readSignature, verifyInstaller };

// CI: node src/signature.js <file>
if (require.main === module) {
  const file = process.argv[2];
  readSignature(file).then(
    (sig) => {
      const why = judge(sig);
      console.log(why ? `NOT signed with the company certificate: ${why}` : `Signed with the company certificate: ${file}`);
      process.exit(why ? 1 : 0);
    },
    (e) => {
      console.error(`Could not read the signature: ${e?.message ?? e}`);
      process.exit(1);
    },
  );
}
