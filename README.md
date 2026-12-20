# Custom TR-069 ACS (Node.js + SQLite)

Implementasi Auto Configuration Server (ACS) ringan berbasis TR-069 (CWMP) sesuai [konsepacs.md](./konsepacs.md).

## Menjalankan

```bash
npm install
cp .env.example .env
npm start
```

- CWMP Server: `http://0.0.0.0:7547/` (HTTP POST dari ONU)
- Management REST API: `http://0.0.0.0:3000/api/...`
- Database: SQLite di `./data/acs.sqlite` (dibuat otomatis)

UI TR-069 ada di aplikasi OPS-GEMDEPE (menu **TR-069**), yang memanggil REST API di atas.

## Simulator ONU (untuk testing tanpa perangkat fisik)

```bash
npm run sim
# atau dengan opsi:
node src/simulator.js --sn ZTETEST001 --vendor ZTE --acs http://127.0.0.1:7547 --interval 30
```

Vendor yang didukung: `ZTE`, `F670L` (path optical `X_ZTE-COM_GponInterfaceConfig` + password `KeyPassphrase`, berbeda dari F609), `Huawei`, `FiberHome`, `CMCC`. Simulator mengirim `Inform` periodik, membuka HTTP server untuk Connection Request (Digest Auth), merespons `GetParameterNames`/`GetParameterValues`/`SetParameterValues`/`Reboot`, dan mengembalikan SOAP Fault `9005` untuk path yang tidak dikenal.

## Konfigurasi (.env)

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `CWMP_PORT` | `7547` | Port CWMP server |
| `API_PORT` | `3000` | Port REST API |
| `DB_PATH` | `./data/acs.sqlite` | Lokasi file SQLite |
| `CONNECTION_REQUEST_TIMEOUT_MS` | `4000` | Timeout HTTP GET Connection Request |
| `CONNECTION_REQUEST_USERNAME` / `_PASSWORD` | kosong | Fallback kredensial jika ONU tidak mengirimnya di Inform |
| `SESSION_TTL_MS` | `600000` | Umur sesi CWMP (cookie) |
| `AUTO_READ_PARAMETERS` | `true` | Otomatis `GET_ALL_PARAMETERS` saat Inform pertama tiap device |
| `PARAMETER_BATCH_SIZE` | `64` | Jumlah parameter per `GetParameterValues` saat dump |
| `CWMP_TRACE` | `false` | `true` untuk log XML CWMP masuk/keluar (debugging modem) |
| `LOG_LEVEL` | `info` | `silent` / `error` / `warn` / `info` / `debug` |

## REST API

| Method | Endpoint | Body |
| --- | --- | --- |
| `GET` | `/api/devices` | - |
| `GET` | `/api/devices/:sn` | - (detail device + vendor + optical paths + riwayat task) |
| `POST` | `/api/devices/:sn/optical` | `{}` opsional `{ "rx_path", "tx_path", "parameters": [] }` |
| `POST` | `/api/devices/:sn/wlan` | `{ "ssid", "password", "enable", "channel" }` (semua opsional, minimal satu) |
| `POST` | `/api/devices/:sn/wlan/read` | `{}` (baca konfigurasi WLAN) |
| `POST` | `/api/devices/:sn/reboot` | `{}` opsional `{ "command_key" }` |
| `POST` | `/api/devices/:sn/parameters/get` | `{ "parameters": ["Path.1", "Path.2"] }` |
| `POST` | `/api/devices/:sn/parameters/set` | `{ "parameters": [{ "name", "value", "type" }], "parameter_key" }` |
| `POST` | `/api/devices/:sn/parameters/read-all` | `{}` opsional `{ "path": "InternetGatewayDevice." }` — dump semua parameter |
| `POST` | `/api/devices/read-all-parameters` | `{}` — dump semua parameter untuk semua device |
| `GET` | `/api/devices/:sn/parameters` | query opsional `?q=` — daftar parameter tersimpan |
| `GET` | `/api/tasks` | query opsional `?sn=&status=&limit=` |
| `GET` | `/api/tasks/:taskId` | - |

Endpoint POST mengembalikan `202` dengan `{ task, connection_request }`. Jika Connection Request gagal/timeout, task tetap `PENDING` dan dieksekusi pada Inform berikutnya.

### Kredensial Connection Request

Banyak modem tidak mengirim `ConnectionRequestUsername/Password` di `Inform` (atau mengirim password kosong). ACS mencoba kandidat kredensial berurutan saat menerima HTTP `401`:

1. Kredensial tersimpan di device (`devices.connection_request_*`)
2. Kredensial hasil discovery (`ManagementServer.ConnectionRequestUsername/Password` di `device_parameters`)
3. Fallback `.env` (`CONNECTION_REQUEST_USERNAME` / `CONNECTION_REQUEST_PASSWORD`)
4. Username yang sama dengan **password kosong** (umum di modem ZTE/CMDC)
5. Tanpa auth

Kredensial yang berhasil otomatis disimpan ke device sehingga request berikutnya langsung berhasil. Timeout/network error tidak di-retry dengan kredensial lain (device tidak terjangkau).

## Alur CWMP

1. ONU `Inform` → ACS simpan/update device, set cookie `acs_session=<uuid>`, balas `InformResponse` dengan `cwmp:ID` yang sama.
2. ONU empty POST (dengan cookie) → ACS kirim task `PENDING` berikutnya (`GetParameterValues`, `SetParameterValues`, `Reboot`) atau `204 No Content`.
3. ONU response / SOAP Fault → task diupdate `SUCCESS`/`FAILED` + `result` JSON, lalu task berikutnya dikirim atau sesi ditutup `204`.

## Parameter Discovery (multi-vendor)

Karena tiap tipe/firmware modem bisa memakai path parameter berbeda (mis. ZTE F609 vs F670L), ACS tidak hanya menebak dari vendor:

1. Saat Inform pertama (jika `AUTO_READ_PARAMETERS=true`), ACS otomatis mengantrekan task `GET_ALL_PARAMETERS`.
2. Task dijalankan multi-step dalam satu sesi CWMP: `GetParameterNames` (`InternetGatewayDevice.`) → `GetParameterValues` per batch (`PARAMETER_BATCH_SIZE`).
3. Nama objek berakhiran titik (mis. `InternetGatewayDevice.DeviceInfo.`) dibuang sebelum `GetParameterValues` — beberapa modem menolak seluruh batch bila ada nama objek.
4. Bila batch tetap ditolak `9005`, ACS otomatis fallback ke pembacaan satu-parameter per request; parameter yang tetap gagal tidak disimpan.
5. Semua parameter disimpan di tabel `device_parameters` (nama, value, writable).
6. ACS mendeteksi path aktual dari daftar nama: RX/TX power (`*RXPower`/`*TXPower`), WLAN (`WLANConfiguration.N.*` termasuk `PreSharedKey`/`KeyPassphrase`), dan `ExternalIPAddress`, lalu menyimpannya di kolom `*_path` pada `devices`.
7. `GET_OPTICAL`, `GET_WLAN`, `SET_WLAN` memakai path hasil discovery (fallback ke mapping vendor bila belum ada).

Catatan protokol: `GetParameterValues` dikirim dalam format SOAP array standar TR-069 (`SOAP-ENC:arrayType="xsd:string[N]"` dengan elemen `<string>`), karena beberapa modem (mis. ZTE F670L) menolak shorthand `<cwmp:ParameterNames>` berulang dengan `9005`.

Bisa dipicu manual lewat tombol **Read All Parameters** (per device), **Read All Devices** (semua device), atau REST API.

## Vendor Optical Mapping (fallback)

Auto-detect berdasarkan `Manufacturer`/`ProductClass` (ZTE, Huawei termasuk typo `X_GponInterafceConfig`, FiberHome/CMDC, CMCC, fallback Generic → CMCC). Normalisasi nilai: dBm langsung, 0.001 dBm, dan 0.1 uW (`10 * log10(val / 10000)`). Nilai RX positif selalu dianggap 0.1 uW (RX dBm tidak mungkin positif), TX kecil tetap dBm. Mapping ini hanya fallback sebelum discovery berjalan.

## Test

```bash
npm test
```

15 test (unit + e2e simulasi ONU dengan Digest Connection Request).
