# Spesifikasi & Blueprint: Custom TR-069 ACS (Node.js)

## 1. Ringkasan Proyek
Membangun **Auto Configuration Server (ACS)** ringan berbasis protokol **TR-069 (CWMP)** menggunakan **Node.js**. Sistem ini difokuskan untuk kebutuhan operasional ISP skala kecil-menengah dengan fitur utama:
1. Registrasi & inventarisasi ONU secara otomatis.
2. Pembacaan redaman optik (*RX/TX Power*) secara *real-time*.
3. Konfigurasi WLAN (SSID, Password, Enable/Disable Wi-Fi).
4. Eksekusi *Reboot* ONU jarak jauh.

---

## 2. Tech Stack yang Direkomendasikan
* **Runtime:** Node.js (v18+ / v20+ LTS)
* **Web Framework:** Express.js atau Fastify
* **XML Parser & Builder:** `fast-xml-parser` (untuk parsing & generate payload SOAP XML)
* **HTTP Client (Connection Request):** `digest-fetch` atau `axios` dengan dukungan HTTP Digest Authentication
* **Database:** PostgreSQL / MariaDB / SQLite (untuk menyimpan data perangkat & antrean tugas)
* **Session & Queue (Opsional untuk skala besar):** Redis atau *In-Memory Map* (untuk skala kecil)

---

## 3. Arsitektur Sistem
Aplikasi dibagi menjadi dua layanan HTTP utama dalam satu proses (atau terpisah):

1. **CWMP Server (Port `7547`):**
   * Menerima koneksi HTTP POST berformat `text/xml` dari perangkat ONU/CPE.
   * Menangani *handshake* SOAP, manajemen sesi berbasis Cookie, dan eksekusi antrean perintah (*Task Queue*).
2. **Management REST API (Port `3000`):**
   * Antarmuka JSON untuk integrasi dengan Dashboard Web / aplikasi NOC.
   * Menerima perintah dari admin, memasukkan perintah ke *Task Queue*, dan memicu *Connection Request* ke ONU.

---

## 4. Alur Kerja Protokol TR-069 (CWMP Session Flow)

Setiap komunikasi **wajib** mengikuti siklus sesi HTTP berikut:

1. **ONU -> ACS (`Inform`):** ONU mengirim HTTP POST berisi XML `cwmp:Inform` (berisi `SerialNumber`, `Manufacturer`, `ProductClass`, `OUI`, dan `ConnectionRequestURL`).
2. **ACS -> ONU (`InformResponse`):** ACS mencatat/memperbarui data ONU di database, membuat `Session-ID` melalui HTTP Header `Set-Cookie`, lalu membalas dengan XML `cwmp:InformResponse`.
3. **ONU -> ACS (`Empty POST`):** ONU mengirim HTTP POST dengan *body* kosong (menyertakan Cookie sesi) sebagai tanda siap menerima perintah.
4. **ACS -> ONU (`RPC Command`):** ACS mengecek *Task Queue* untuk `SerialNumber` terkait:
   * Jika ada antrean: ACS mengirim XML RPC (`GetParameterValues`, `SetParameterValues`, atau `Reboot`).
   * Jika antrean kosong: ACS membalas dengan HTTP Status `204 No Content` (sesi berakhir).
5. **ONU -> ACS (`RPC Response`):** ONU membalas hasil eksekusi perintah (`GetParameterValuesResponse`, `SetParameterValuesResponse`, `RebootResponse`, atau `SOAP Fault`).
6. **ACS -> ONU (`Next Task / 204`):** ACS memproses/menyimpan hasil ke database, lalu mengirim tugas berikutnya jika masih ada, atau menutup sesi dengan `204 No Content`.

### Mekanisme Real-Time (Connection Request)
Agar perintah dari REST API langsung dieksekusi tanpa menunggu jadwal *Periodic Inform* ONU:
1. REST API menyimpan tugas ke *Task Queue*.
2. Sistem mengambil `ConnectionRequestURL` milik ONU dari database.
3. Sistem melakukan HTTP `GET` ke URL tersebut menggunakan **HTTP Digest Authentication** (username & password Connection Request).
4. ONU merespons `200 OK` dan segera menginisiasi sesi `Inform` baru ke Port `7547`.

---

## 5. Mapping Parameter TR-069 (Data Model TR-098)

### A. Informasi Dasar & Koneksi
* **Connection Request URL:** `InternetGatewayDevice.ManagementServer.ConnectionRequestURL`
* **External IP (PPPoE/IPoE):** `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress`
* **Uptime:** `InternetGatewayDevice.DeviceInfo.UpTime`

### B. Konfigurasi WLAN (SSID 1)
* **Enable/Disable Wi-Fi:** `InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable` (`xsd:boolean`)
* **Nama SSID:** `InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID` (`xsd:string`)
* **Password Wi-Fi:**
  * Umum: `InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey` (`xsd:string`)
  * Alternatif (beberapa vendor): `InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase` (`xsd:string`)
* **Channel:** `InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Channel` (`xsd:unsignedInt`)

### C. Redaman Optik / RX & TX Power (Vendor-Specific)
Sistem harus memiliki **Vendor Auto-Detect Mapper** berdasarkan `Manufacturer` atau `ProductClass` saat `Inform` masuk:

| Vendor / Tipe ONU | Path RX Power (Redaman Terima) | Path TX Power (Redaman Kirim) |
| :--- | :--- | :--- |
| **ZTE (F609, F670L, dll)** | `InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower` | `...X_ZTE-COM_WANPONInterfaceConfig.TXPower` |
| **Huawei (HG8245H/A, dll)** | `InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower` *(perhatikan typo bawaan Huawei: `Interafce`)* | `...X_GponInterafceConfig.TXPower` |
| **FiberHome / CMDC / XPON** | `InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower` | `...X_CT-COM_EponInterfaceConfig.TXPower` |
| **Alternatif CMCC / Umum** | `InternetGatewayDevice.WANDevice.1.X_CMCC_EponInterfaceConfig.RXPower` | `...X_CMCC_EponInterfaceConfig.TXPower` |

> **Catatan Konversi Nilai Redaman:**
> * Beberapa ONU mengembalikan string langsung dalam dBm (contoh: `-20.45`).
> * Beberapa ONU (seperti ZTE/FiberHome tertentu) mengembalikan nilai integer dalam satuan 0.1 uW atau 0.001 dBm. Sistem harus menyediakan fungsi normalisasi nilai (misal: jika nilai positif besar, konversi menggunakan rumus `10 * Math.log10(val / 10000)` atau pembagian skala sesuai vendor).

---

## 6. Desain Skema Database

### Tabel `devices`
* `id` (PK)
* `serial_number` (VARCHAR, Unique, Index)
* `oui` (VARCHAR)
* `manufacturer` (VARCHAR)
* `product_class` (VARCHAR)
* `connection_request_url` (VARCHAR)
* `connection_request_username` (VARCHAR, nullable)
* `connection_request_password` (VARCHAR, nullable)
* `wan_ip` (VARCHAR)
* `rx_power` (FLOAT, nullable)
* `tx_power` (FLOAT, nullable)
* `ssid` (VARCHAR, nullable)
* `last_inform` (TIMESTAMP)

### Tabel `tasks` (Antrean Perintah)
* `id` (PK)
* `serial_number` (FK -> `devices.serial_number`)
* `action` (ENUM: `GET_OPTICAL`, `GET_WLAN`, `SET_WLAN`, `REBOOT`, `CUSTOM_GET`, `CUSTOM_SET`)
* `payload` (JSON — menyimpan daftar parameter & value)
* `status` (ENUM: `PENDING`, `SENT`, `SUCCESS`, `FAILED`)
* `result` (JSON, nullable — menyimpan response atau pesan SOAP Fault)
* `created_at` (TIMESTAMP)
* `updated_at` (TIMESTAMP)

---

## 7. Spesifikasi REST API (Port 3000)

| Method | Endpoint | Deskripsi | Body / Payload |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/devices` | Menampilkan daftar semua ONU & status terakhir | - |
| `GET` | `/api/devices/:sn` | Detail satu ONU (redaman terakhir, SSID, IP, riwayat task) | - |
| `POST` | `/api/devices/:sn/optical` | Memicu pembacaan redaman RX/TX secara *real-time* | `{}` (opsional: custom path) |
| `POST` | `/api/devices/:sn/wlan` | Mengubah konfigurasi Wi-Fi ONU | `{ "ssid": "NamaWiFi", "password": "PasswordBaru", "enable": true }` |
| `POST` | `/api/devices/:sn/reboot` | Mengirim perintah *reboot* ke ONU | `{}` |
| `GET` | `/api/tasks/:taskId` | Mengecek status eksekusi task (`PENDING`/`SUCCESS`/`FAILED`) | - |

---

## 8. Requirement Teknis & Edge Cases (Wajib Diperhatikan)

1. **Session Tracking Wajib Menggunakan Cookie:**
   * Jangan melacak sesi CWMP menggunakan IP address (`req.ip`) karena banyak ONU bisa berada di belakang NAT yang sama. Gunakan `Set-Cookie: acs_session=<uuid>` saat membalas `InformResponse` dan baca kembali header `Cookie` pada *request* berikutnya.
2. **SOAP Namespace & Header ID:**
   * ONU sangat sensitif terhadap `<cwmp:ID>`. Server wajib menyalin nilai `ID` yang dikirim ONU di `Inform` ke dalam `InformResponse`.
   * XML Parser harus dikonfigurasi agar toleran terhadap variasi prefix namespace (`soap:`, `soapenv:`, `SOAP-ENV:`, `cwmp:`).
3. **Penanganan SOAP Fault:**
   * Jika ONU membalas dengan `<Fault>` (misal: `9005 Invalid parameter name` karena path redaman tidak cocok), sistem harus menandai task sebagai `FAILED`, menyimpan kode error, dan tetap menutup sesi dengan `204 No Content` agar ONU tidak *hanging*.
4. **Timeout Connection Request:**
   * Berikan batas waktu (*timeout*) 3–5 detik saat melakukan HTTP GET ke `ConnectionRequestURL`. Jika gagal/timeout, task tetap dibiarkan berstatus `PENDING` di database agar tetap dieksekusi saat ONU melakukan *Periodic Inform* berikutnya.