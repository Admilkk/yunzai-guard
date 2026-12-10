import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { compileWindowsSandbox } from "../dist/sandbox/windows.js"

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test(
  "denied-directory protection keeps inherited generic access masks without adding rights",
  { skip: process.platform !== "win32", timeout: 30000 },
  () => {
    const helper = Buffer.from(compileWindowsSandbox()).toString("base64")
    const script = `
$ErrorActionPreference='Stop'
$helper=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${helper}'))
$type=[Reflection.Assembly]::LoadFrom($helper).GetType('GuardSandbox')
$method=$type.GetMethod('ProtectedDeniedBaseline',[Reflection.BindingFlags]'NonPublic,Static')
$before=New-Object Security.AccessControl.DirectorySecurity
$access=[Security.AccessControl.AccessControlSections]::Access
$before.SetSecurityDescriptorSddlForm('D:AI(A;OICI;FA;;;SY)(A;OICIIOID;GA;;;CO)',$access)
function Describe($acl) {
  $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|ForEach-Object{
    @{sid=$_.IdentityReference.Value;mask=[int]$_.FileSystemRights;inheritance=[int]$_.InheritanceFlags;propagation=[int]$_.PropagationFlags;type=[int]$_.AccessControlType;inherited=$_.IsInherited}
  })
  @{protected=$acl.AreAccessRulesProtected;rules=$rules}
}
$after=$method.Invoke($null,@($before.PSObject.BaseObject))
$withAppGrant=New-Object Security.AccessControl.DirectorySecurity
$withAppGrant.SetSecurityDescriptorSddlForm('D:AI(A;OICI;FA;;;SY)(A;;FR;;;AC)',$access)
$rejection=$null
try { $method.Invoke($null,@($withAppGrant.PSObject.BaseObject)) | Out-Null }
catch { $rejection=$_.Exception.InnerException.Message }
@{original=(Describe $before);promoted=(Describe $after);rejection=$rejection}|ConvertTo-Json -Depth 5 -Compress
`
    const facts = JSON.parse(
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      }),
    )
    const generic = facts.original.rules.find(rule => rule.sid === "S-1-3-0")
    assert.equal(facts.original.protected, false)
    assert.deepEqual(generic, {
      sid: "S-1-3-0",
      mask: 0x10000000,
      inheritance: 3,
      propagation: 2,
      type: 0,
      inherited: true,
    })
    assert.equal(facts.promoted.protected, true)
    // This fixture contains only allow ACEs; canonicalizing their order
    // cannot grant different access. Compare all other fields byte-exactly.
    const bySid = (left, right) => left.sid.localeCompare(right.sid)
    assert.deepEqual(
      facts.promoted.rules.sort(bySid),
      facts.original.rules.map(rule => ({ ...rule, inherited: false })).sort(bySid),
    )
    assert.match(facts.rejection, /untracked AppContainer read grant/)
  },
)

test(
  "denied-directory restoration preserves coalesced original explicit ACEs and refuses conflicts",
  { skip: process.platform !== "win32", timeout: 30000 },
  () => {
    const helper = Buffer.from(compileWindowsSandbox()).toString("base64")
    const script = `
$ErrorActionPreference='Stop'
$helper=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${helper}'))
$type=[Reflection.Assembly]::LoadFrom($helper).GetType('GuardSandbox')
$flags=[Reflection.BindingFlags]'NonPublic,Static'
$protect=$type.GetMethod('ProtectedDeniedBaseline',$flags)
$restore=$type.GetMethod('RestoreDeniedInheritance',$flags)
$verify=$type.GetMethod('CheckDeniedRestored',$flags)
$access=[Security.AccessControl.AccessControlSections]::Access
function NewAcl($sddl) {
  $a=New-Object Security.AccessControl.DirectorySecurity
  $a.SetSecurityDescriptorSddlForm($sddl,$access)
  $a
}
function ReadRule($acl,$sid) {
  $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]) | Where-Object {$_.IdentityReference.Value -eq $sid}
}
function AddReadAttributes($acl,$sidText) {
  $sid=New-Object Security.Principal.SecurityIdentifier $sidText
  $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,[Security.AccessControl.FileSystemRights]::ReadAttributes,[Security.AccessControl.AccessControlType]::Allow)
  $acl.AddAccessRule($rule)
}
function Rejection([scriptblock]$action) {
  try { & $action | Out-Null; return $null }
  catch { return $_.Exception.InnerException.Message }
}
$before=NewAcl 'D:(A;;FA;;;BA)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;SY)(A;OICIIOID;GA;;;CO)'
$initial=$protect.Invoke($null,@($before.PSObject.BaseObject))
$ledger=[Activator]::CreateInstance($type.GetNestedType('DeniedDirectoryLedger'))
$ledger.originalDacl=$before.GetSecurityDescriptorSddlForm($access)
$ledger.protectedDacl=$initial.GetSecurityDescriptorSddlForm($access)
$unrelatedSid='S-1-5-32-555'
AddReadAttributes $initial $unrelatedSid
$unrelatedMask=[int](ReadRule $initial $unrelatedSid).FileSystemRights
$intended=$restore.Invoke($null,@($initial.PSObject.BaseObject,$ledger.PSObject.BaseObject))
$ledger.restoreDacl=$intended.GetSecurityDescriptorSddlForm($access)
$verify.Invoke($null,@($intended.PSObject.BaseObject,$ledger.PSObject.BaseObject)) | Out-Null
$conflict=NewAcl $ledger.protectedDacl
AddReadAttributes $conflict 'S-1-5-32-544'
$conflictError=Rejection { $restore.Invoke($null,@($conflict.PSObject.BaseObject,$ledger.PSObject.BaseObject)) }
$legacy=NewAcl 'D:'
$ledger.restoreDacl='D:'
$replayError=Rejection { $verify.Invoke($null,@($legacy.PSObject.BaseObject,$ledger.PSObject.BaseObject)) }
@{protected=$ledger.protectedDacl;intended=$intended.GetSecurityDescriptorSddlForm($access);originalStillProtected=$intended.AreAccessRulesProtected;otherBefore=$unrelatedMask;otherAfter=[int](ReadRule $intended $unrelatedSid).FileSystemRights;conflict=$conflictError;replay=$replayError}|ConvertTo-Json -Compress
`
    const facts = JSON.parse(
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      }),
    )
    assert.match(facts.protected, /\(A;OICI;FA;;;BA\)/)
    assert.doesNotMatch(
      facts.protected,
      /\(A;;FA;;;BA\)/,
      "Exercise actual Windows ACE coalescence",
    )
    assert.match(
      facts.intended,
      /\(A;;FA;;;BA\)/,
      "Restore the original non-inheritable explicit ACE",
    )
    assert.equal(facts.originalStillProtected, false)
    assert.ok(facts.otherBefore > 0)
    assert.equal(
      facts.otherAfter,
      facts.otherBefore,
      "Preserve unrelated ACL writes during isolation",
    )
    assert.match(facts.conflict, /original explicit ACL conflicts with an external change/)
    assert.match(facts.replay, /restoration intent omits an original explicit ACL entry/)
  },
)

test(
  "private ACL lock files reject aliases and altered metadata before modifying an external target",
  { skip: process.platform !== "win32", timeout: 30000 },
  () => {
    const root = fs.mkdtempSync(path.join(repository, "tests/runs/windows-lock-metadata-"))
    const privatePath = path.join(root, "private"),
      external = path.join(root, "external")
    const payload = Buffer.from(
      JSON.stringify({ root, privatePath, external, helper: compileWindowsSandbox() }),
    ).toString("base64")
    const script = String.raw`$ErrorActionPreference='Stop'
$data=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__INPUT__'))|ConvertFrom-Json
$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
foreach($path in @($data.privatePath,$data.external)) {
  $acl=New-Object Security.AccessControl.DirectorySecurity
  $acl.SetOwner($owner);$acl.SetAccessRuleProtection($true,$false)
  foreach($sid in @($owner,(New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'))) {$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,[Security.AccessControl.FileSystemRights]::FullControl,([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit),[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)))}
  [IO.Directory]::CreateDirectory([string]$path,$acl)|Out-Null
}
$type=[Reflection.Assembly]::LoadFrom([string]$data.helper).GetType('GuardSandbox')
$method=$type.GetMethod('SharedStoreLock',[Reflection.BindingFlags]'NonPublic,Static')
$ordinary=Join-Path $data.privatePath 'ordinary.lock'
$held=$method.Invoke($null,@([string]$ordinary));$held.Dispose()
$again=$method.Invoke($null,@([string]$ordinary));$again.Dispose()
@{ordinary=$ordinary;ordinaryAndRepeat=$true}|ConvertTo-Json -Compress
`.replace("__INPUT__", payload)
    const initial = JSON.parse(
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      }),
    )
    const sharedInput = { helper: compileWindowsSandbox(), root, privatePath, external }
    const inspect = filename => {
      const input = Buffer.from(JSON.stringify({ ...sharedInput, filename })).toString("base64")
      const probe = `$ErrorActionPreference='Stop';$data=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${input}'))|ConvertFrom-Json;$type=[Reflection.Assembly]::LoadFrom([string]$data.helper).GetType('GuardSandbox');try{$held=$type.GetMethod('SharedStoreLock',[Reflection.BindingFlags]'NonPublic,Static').Invoke($null,@([string]$data.filename));$held.Dispose();@{accepted=$true}|ConvertTo-Json -Compress}catch{@{accepted=$false;error=$_.Exception.InnerException.Message}|ConvertTo-Json -Compress}`
      return JSON.parse(
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 10000,
        }),
      )
    }
    const link = path.join(privatePath, "junction")
    fs.symlinkSync(external, link, "junction")
    const missingTarget = path.join(external, "must-not-create.lock")
    const junctionResult = inspect(path.join(link, "must-not-create.lock"))
    assert.equal(junctionResult.accepted, false)
    assert.match(junctionResult.error, /reparse point/)
    assert.equal(fs.existsSync(missingTarget), false)
    const hardlink = path.join(privatePath, "hardlink.lock")
    fs.linkSync(initial.ordinary, hardlink)
    const hardlinkResult = inspect(hardlink)
    assert.equal(hardlinkResult.accepted, false)
    assert.match(hardlinkResult.error, /one hard link/)
    const loose = path.join(root, "non-private.lock")
    fs.writeFileSync(loose, "unchanged")
    // Elevated runners can default the owner to Administrators. Pin this
    // fixture to the current user and deliberately leave a second principal.
    const loosePath = Buffer.from(loose).toString("base64")
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference='Stop';$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${loosePath}'));$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User;$acl=[IO.File]::GetAccessControl($p);$acl.SetOwner($owner);$sid=New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545';$rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,[Security.AccessControl.FileSystemRights]::Read,[Security.AccessControl.AccessControlType]::Allow);$acl.AddAccessRule($rule);[IO.File]::SetAccessControl($p,$acl)`,
      ],
      { encoding: "utf8", windowsHide: true, timeout: 10000 },
    )
    const looseResult = inspect(loose)
    assert.equal(looseResult.accepted, false)
    assert.match(looseResult.error, /owner-private/)
    assert.equal(fs.readFileSync(loose, "utf8"), "unchanged")
    let fileSymlink
    try {
      fs.symlinkSync(
        path.join(external, "missing-file-symlink-target"),
        path.join(privatePath, "file-symlink.lock"),
        "file",
      )
      fileSymlink = inspect(path.join(privatePath, "file-symlink.lock"))
      assert.equal(fileSymlink.accepted, false)
      assert.equal(fs.existsSync(path.join(external, "missing-file-symlink-target")), false)
    } catch (error) {
      if (error.code !== "EPERM") throw error
      fileSymlink = {
        skipped: true,
        reason: "Host file symlink creation requires a privilege unavailable to this test user",
      }
    }
    fs.writeFileSync(
      path.join(root, "report.json"),
      JSON.stringify(
        {
          root,
          initial,
          junctionResult,
          hardlinkResult,
          looseResult,
          fileSymlink,
          status: "private-lock-alias-checks-passed",
        },
        null,
        2,
      ) + "\n",
    )
  },
)
