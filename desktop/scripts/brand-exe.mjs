// Puts the Octavious icon and name into Octavious.exe, without needing Windows or Wine.
import { readFileSync, writeFileSync } from 'node:fs';
import * as ResEdit from 'resedit';

const exePath = 'dist/win-unpacked/Octavious.exe';
const icoPath = process.argv[2] || 'build/icon.ico';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const [major, minor, patch] = pkg.version.split('.').map(Number);

const exe = ResEdit.NtExecutable.from(readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);

const ico = ResEdit.Data.IconFile.from(readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const groupId = groups.length ? groups[0].id : 1;
const lang = groups.length ? groups[0].lang : 1033;
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, groupId, lang, ico.icons.map((i) => i.data));

const versions = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
const vi = versions[0] || ResEdit.Resource.VersionInfo.createEmpty();
vi.setFileVersion(major, minor, patch, 0, 1033);
vi.setProductVersion(major, minor, patch, 0, 1033);
vi.setStringValues({ lang: 1033, codepage: 1200 }, {
  ProductName: 'Octavious',
  FileDescription: 'Octavious',
  CompanyName: 'Octavious',
  InternalName: 'Octavious',
  OriginalFilename: 'Octavious.exe',
  LegalCopyright: 'Octavious',
  FileVersion: pkg.version,
  ProductVersion: pkg.version,
});
vi.outputToResourceEntries(res.entries);

res.outputResource(exe);
writeFileSync(exePath, Buffer.from(exe.generate()));
console.log('branded', exePath);
