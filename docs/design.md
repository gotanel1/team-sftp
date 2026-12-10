# team-sftp — Design

VS Code extension สำหรับอัปโหลด/ดาวน์โหลดไฟล์ผ่าน SFTP ที่ตรวจ conflict ก่อนอัปโหลด กันคนในทีมทับงานกัน

## Understanding Summary
- **สิ่งที่สร้าง:** VS Code extension SFTP ใช้แทนตัว SFTP เดิม
- **ทำไม:** คนในทีมอัปโหลดทับกัน โค้ดบางส่วนหาย
- **ผู้ใช้:** ทุกคนในทีมใช้ extension นี้ (ไม่มีเครื่องมืออื่นปน)
- **วิธีกันทับ:** ตรวจตอนอัปโหลด → diff / merge / เขียนทับ / ยกเลิก ไม่มีการล็อกไฟล์
- **v1:** `sftp.json`, upload on save + conflict check, download, sync ทั้งโฟลเดอร์, Remote Explorer, แจ้งเตือนไฟล์เปลี่ยนบนเซิร์ฟเวอร์
- **Non-goals v1:** หลาย profile, ล็อกไฟล์, sync การลบไฟล์ (FTP เพิ่มทีหลังตามคำขอ ดู Decision Log)

## Assumptions
1. ทีมไม่เกิน ~10 คน, เซิร์ฟเวอร์ Linux ที่มี SSH/SFTP หรือ FTP/FTPS
2. โปรเจกต์ไม่เกินหลักพันไฟล์ เช็ก conflict ต่อการ save หนึ่งครั้ง < 1 วินาที
3. ใช้ SSH key เป็นหลัก รหัสผ่านเก็บใน VS Code SecretStorage ไม่เขียนลงไฟล์
4. Watcher เช็กเฉพาะไฟล์ที่เปิดอยู่ ตอนเปิดไฟล์และทุก 30 วินาที
5. ใช้ภายในทีม ติดตั้งจาก `.vsix`
6. Merge ได้เฉพาะไฟล์ข้อความ ไฟล์ binary มีแค่ดู/เขียนทับ/ยกเลิก

## Architecture
TypeScript + VS Code Extension API · dependencies: `ssh2-sftp-client`, `basic-ftp`, `node-diff3`

| Module | หน้าที่ |
|---|---|
| `config.ts` | อ่าน/ตรวจ `.vscode/sftp.json`, ดึงรหัสผ่านจาก SecretStorage |
| `connection.ts` | การเชื่อมต่อ SFTP ตัวเดียว, ต่อใหม่ให้เอง |
| `ftpRemote.ts` | แบบเดียวกันสำหรับ FTP/FTPS (interface `RemoteFs` เดียวกัน) |
| `baseStore.ts` | base ต่อไฟล์ (เนื้อหา + mtime/size/hash ตอน sync ล่าสุด) ใน `context.storageUri` |
| `meta.ts` | `<remotePath>/.sftp-meta/<path>.json` = `{hash, user, time}` ชื่อผู้ใช้จาก `git config user.name` หรือ `sftp.json` |
| `conflict.ts` | ฟังก์ชัน pure: (base, remote stat, remote hash, meta) → clean / conflict(ใคร, เมื่อไร) + 3-way merge |
| `transfer.ts` | upload / download flow |
| `sync.ts` | sync ทั้งโฟลเดอร์ |
| `remoteExplorer.ts` | TreeDataProvider ไฟล์บนเซิร์ฟเวอร์ |
| `watcher.ts` | เช็กไฟล์ที่เปิดอยู่ |
| `extension.ts` | คำสั่ง + hook ตอน save |

**หลักการ:** ไฟล์บนเซิร์ฟเวอร์เป็นตัวจริงเสมอ meta เป็นข้อมูลเสริมเพื่อบอกว่าใครแก้ ถ้า meta ไม่ตรงกับไฟล์ = conflict แบบ "ไม่ทราบผู้แก้"

## Upload Flow
1. `stat` ไฟล์บนเซิร์ฟเวอร์
   - ไม่มีไฟล์ + ไม่มี base → ไฟล์ใหม่ อัปโหลด
   - ไม่มีไฟล์ + มี base → ถูกลบ = conflict
   - มีไฟล์ + ไม่มี base → conflict
2. mtime + size ตรงกับ base → ข้อ 4
3. ไม่ตรง → ดาวน์โหลดมา hash: เท่ากับ base → ไม่ conflict (อัปเดต stat ใน base) / ต่างกัน → conflict (อ่าน meta หาผู้แก้)
4. อัปโหลดเป็น `file.<random>.tmp` → `stat` ไฟล์จริงซ้ำ → rename ทับ → เขียน meta → อัปเดต base

### Conflict
แจ้ง *"index.php ถูกแก้โดย สมชาย เมื่อ 10 นาทีก่อน"*

| ปุ่ม | ผล |
|---|---|
| ดู diff | `vscode.diff` remote ↔ local |
| Merge | diff3(base, local, remote) ไม่มีบรรทัดชน → ใส่ผลในไฟล์ + **อัปโหลดทันที** · มีบรรทัดชน → ใส่ marker `<<<<<<< ของคุณ` / `>>>>>>> สมชาย` ห้ามอัปโหลดจนกว่าจะลบ marker หมด |
| เขียนทับ | ยืนยันอีกชั้น, meta บันทึกว่าเขียนทับ |
| ยกเลิก | ไม่อัปโหลด, ⚠ ที่ status bar, save ครั้งต่อไปไม่ถามซ้ำ |

**เริ่มใช้ครั้งแรก:** กด Download folder หนึ่งครั้งเพื่อสร้าง base ทุกไฟล์

**ความเสี่ยงที่ยอมรับ:** สองคนอัปโหลดในช่วงไม่กี่ ms ระหว่าง `stat` กับ rename คนหลังทับคนแรก (ต้องล็อกถึงจะกันได้ 100%) meta และ watcher ช่วยให้เห็นทีหลัง

## Sync Folder
- ไล่ไฟล์ทั้งสองฝั่ง (ข้าม `ignore`, `.sftp-meta`) เทียบกับ base: แก้ในเครื่อง → upload / แก้บนเซิร์ฟเวอร์ → download / แก้ทั้งสอง หรือไม่มี base → conflict
- แสดงสรุป "อัปโหลด 5 · ดาวน์โหลด 3 · conflict 2" ให้ยืนยันก่อน, conflict จัดการทีละไฟล์ตอนท้าย
- ไม่ sync การลบใน v1 (แสดงในรายการเท่านั้น)
- โอนพร้อมกันสูงสุด 4 ไฟล์

## Watcher
เช็กไฟล์ที่เปิดอยู่ตอนเปิดและทุก 30 วินาที (`stat` อย่างเดียว) เปลี่ยน → ⚠ status bar + แจ้งเตือน 1 ครั้งต่อการเปลี่ยน: ดู diff / ดาวน์โหลด / ไม่สนใจ

## Remote Explorer
โหลดทีละโฟลเดอร์ (lazy), กดไฟล์ = ดาวน์โหลด + สร้าง base, ซ่อน `.sftp-meta`

## Error Handling
| เหตุการณ์ | ระบบทำ |
|---|---|
| เน็ตหลุด | retry 3 ครั้ง → "ออฟไลน์" ที่ status bar, ไฟล์ในเครื่องไม่หาย, ไฟล์ค้างอัปโหลดมีเครื่องหมาย |
| อัปโหลดล้มกลางทาง | ลบ tmp, ไฟล์จริงไม่ถูกแตะ |
| เขียน meta ไม่ผ่าน | แจ้งเตือน, คนอื่นเห็น "ไม่ทราบผู้แก้" |
| auth ผิด / ไม่มีสิทธิ์ | บอกสาเหตุชัด ไม่ retry วน |

## Testing
- **Unit:** `conflict.ts` ทุกกรณีในตาราง + merge
- **Integration:** SFTP server ใน Docker (`atmoz/sftp`) จำลอง 2 คน: conflict, merge แล้วอัปโหลด, อัปโหลดล้มกลางทาง ชุดเดียวกันรันกับ ProFTPD + FTPS ใน Docker ด้วย
- **Smoke:** `@vscode/test-electron` save → อัปโหลดจริง

## Decision Log
| ตัดสินใจ | ทางเลือกอื่น | เหตุผล |
|---|---|---|
| ทุกคนใช้ extension นี้ | ปนเครื่องมืออื่น | ผู้ใช้ยืนยัน ทำให้แชร์ meta ผ่านเซิร์ฟเวอร์ได้ |
| ตรวจตอนอัปโหลด + merge | ล็อกไฟล์ / ทั้งสองแบบ | ไม่มีปัญหาล็อกค้าง ไม่ต้องมีระบบกลาง งานน้อยสุด |
| v1 มี sync, Remote Explorer, watcher | แค่ตัวหลัก | ผู้ใช้เลือก |
| ไม่ทำหลาย profile ใน v1 | ทำเลย | ผู้ใช้ไม่เลือก |
| แนวทาง B: base ในเครื่อง + meta บนเซิร์ฟเวอร์ | A ไม่มีชื่อผู้แก้ / C git บนเซิร์ฟเวอร์ | อยากรู้ว่าใครแก้ ไม่ต้องลง git บนเซิร์ฟเวอร์ |
| ไฟล์จริงเป็นตัวตัดสิน meta เป็นข้อมูลเสริม | เชื่อ meta อย่างเดียว | กัน meta ไม่ตรงแล้วทับเงียบ |
| Merge ไม่มีบรรทัดชน → อัปโหลดทันที | รอ save | ผู้ใช้เลือก, มี marker ยังต้องแก้ก่อนกันโค้ดพัง |
| ไม่มี base = conflict | อัปโหลดเลย | ผู้ใช้เลือก กันทับตอนติดตั้งใหม่/เปลี่ยนเครื่อง |
| ยอมรับช่วงแคบระหว่าง stat กับ rename | ล็อกไฟล์ | ผู้ใช้เลือกไม่ล็อก |
| ไม่ sync การลบใน v1 | ลบตามกันอัตโนมัติ | ลบผิดกู้ยาก |
| สรุปรายการก่อน sync | sync เลย | เห็นก่อนว่าจะเกิดอะไร |
| meta ไม่บันทึกว่าเป็นการเขียนทับ (ต่างจากตาราง Conflict ด้านบน) | เพิ่ม field `overwrite` ใน meta | meta บันทึกคนอัปโหลดล่าสุดเสมอ รวมถึงตอนเขียนทับ ซึ่งพอให้คนถัดไปรู้ว่าใครแก้ field เพิ่มไม่มีใครใช้ |
| เพิ่ม FTP/FTPS (`"protocol": "ftp"`) | SFTP อย่างเดียว | ผู้ใช้ขอ: เซิร์ฟเวอร์ Plesk ของทีมปิด SFTP ของ user นี้ และอยากใช้ `sftp.json` เดิมได้เลย ทุกส่วนคุยผ่าน interface `RemoteFs` กฎเดิมใช้ครบ (ไฟล์จริงตัดสิน, temp → stat ซ้ำ → rename, ชื่อจากเซิร์ฟเวอร์ผ่าน safeName, retry เฉพาะ connection) |
| FTP เป็น FTPS (AUTH TLS) โดย default, `"secure": false` ได้แต่เตือน | FTP ธรรมดาเป็น default | FTP ธรรมดาส่งรหัสผ่านเป็นข้อความ เซิร์ฟเวอร์ของทีมรองรับ AUTH TLS อยู่แล้ว |
| FTPS จำ fingerprint ใบรับรองแบบ TOFU เหมือน host key ของ SSH และตรวจก่อน login | ตรวจกับ CA / ไม่ตรวจ | ใบรับรองของ hosting มัก self-signed หรือออกให้ชื่ออื่นที่ไม่ใช่ IP ตรวจแบบ CA จะต่อไม่ได้ ไม่ตรวจเลยเท่ากับไม่กัน MITM ตรวจก่อน login เพื่อไม่ส่งรหัสผ่านให้เครื่องปลอม data connection ทุกอันต้อง resume TLS session ที่ตรวจแล้ว หรือมีใบรับรองเดียวกัน ไม่งั้นยกเลิกก่อนใช้ข้อมูล |
| rename ทับไม่ได้ (FTP และ SFTP ที่ไม่มี posix-rename) → ย้ายของเดิมเป็น `.bak.sftp-tmp` ก่อน ลบเมื่อของใหม่เข้าที่ ไม่สำเร็จย้ายกลับ | ลบของเดิมแล้ว rename | ถ้าลบแล้ว rename ไม่ผ่าน เซิร์ฟเวอร์จะไม่เหลือไฟล์ไหนเลย |
| FTP: stat ใช้ MLST (fact ชุดเดียวกับ MLSD ของ list) ปัดเวลาเป็นวินาที list ที่ไม่มีเวลา stat ทีละไฟล์ | SIZE+MDTM | MDTM บางเซิร์ฟเวอร์เป็นเวลาท้องถิ่น/ละเอียดต่างกัน เวลาไม่ตรงทำให้ sync ดาวน์โหลดไฟล์ที่ไม่เปลี่ยนซ้ำทุกรอบ |
