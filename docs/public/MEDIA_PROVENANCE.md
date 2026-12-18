# Media provenance

Audit date: 18 December 2026. Images in this collection are unmodified frames from the actual native **EmergMesh Companion 0.5.0**. The application displays **synthetic demonstration data**. Device names, people, roles, topology and metrics shown here do not document a live organization or operational infrastructure.

## Capture and final candidate

The Windows host captured the last successfully presented GPU client frame of a real HWND. This is neither a browser mockup nor a generative reconstruction. Capture metadata records Intel(R) Iris(R) Xe Graphics, hardware rendering, and 120 DPI. No new application run is claimed by this documentation change.

| Record | Exact value |
| --- | --- |
| Original capture application | `eb5ac365d83a36e3e685984bfdf040ce22391e2e` |
| Original capture ExoUI | `7c966710c0d4c80235bc898aa53d5905d64f85d2` |
| Final application source | `4be6f012ab45310113a9019e81b32fd0b968196f` |
| Final ExoUI source | `4f3e8574b35e54a92d57394614549f7d5d61830c` |
| Application EXE SHA-256 | `a66dab1f58275c31f4fd0f741d98d587f9879b0e95e985c51776fb3ab124b853` |
| Original 33-frame capture ZIP SHA-256 | `83f7c06226e1e7958481c6f0e0927a308a2cd81d27db24ca647a41da9b3c7bf5` |

The [public R4 receipt](https://github.com/Garyu-tt/EmergMesh/pull/1576#issuecomment-7852209482) records the hardware run. The [R5 identity receipt](https://github.com/Garyu-tt/EmergMesh/pull/1576#issuecomment-7852503705) records matching SHA-256 and length for the final application, installer and test binaries. Thus the original execution evidence applies to the final delivered bytes; the original capture pins are retained rather than renamed as a fresh R5 run.

## Included images

The machine-readable [PROVENANCE.json](../assets/screenshots/PROVENANCE.json) stores each original filename, SHA-256, byte count, frame number, resolution and DPI. Files were copied without changing their pixels. Both Home frames and topology are 1704 × 982 pixels; the narrow Zephyr frame is 1025 × 850 pixels. The selected frames were visually inspected before inclusion. The narrow Zephyr view avoids publishing a local QA profile path visible behind the panel in the original wide settings view.

### Home — Obsidian

![Actual Companion 0.5.0 Home in Obsidian; synthetic demonstration data](../assets/screenshots/companion-0.5.0-home-dark.png)

Original: `After-050-dark-home.png`. The four summary metrics and device rows are synthetic demo state, not measured production capacity.

### Home — Daylight

![Actual Companion 0.5.0 Home in Daylight; synthetic demonstration data](../assets/screenshots/companion-0.5.0-home-light.png)

Original: `After-050-light-home.png`. This is the same native application and dataset in the light theme.

### Network topology

![Actual Companion 0.5.0 topology; synthetic nodes and connections](../assets/screenshots/companion-0.5.0-network-dark.png)

Original: `After-050-dark-network.png`. The network graph visualizes the demo model; it does not prove discovery, enrollment, VPN connectivity or a live infrastructure adapter.

### Zephyr

![Actual Companion 0.5.0 Zephyr in a narrow native window; synthetic sessions and connections](../assets/screenshots/companion-0.5.0-zephyr-dark.png)

Original: `After-050-dark-zephyr-820.png`. Theme, local sound controls, demo VPN status and synthetic session state are part of the actual interface. The full original narrow frame is preserved; it is not a crop of a wider window.

## Source and notices

Application source: [Companion 0.5.0 at the final pin](https://github.com/Garyu-tt/EmergMesh/tree/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native). The [native notice](https://github.com/Garyu-tt/EmergMesh/blob/4be6f012ab45310113a9019e81b32fd0b968196f/companion/native/NOTICE.md) records component ownership and distribution terms. Complete [Lucide ISC / Feather MIT](../assets/screenshots/LICENSES/Lucide-1.31.0.txt) and [ExoUI MIT](../assets/screenshots/LICENSES/ExoUI-MIT.txt) notices accompany the copied media. Screenshots are evidence of the original interface, not a transfer of upstream authorship.

The banner, logo and architecture illustrations are presentation graphics, separately stored under `docs/assets/brand`; editable generation source and Work Sans notices are under `design/public-identity`. Architecture illustrations summarize verified boundaries and marked workstreams; they are not screenshots. See [Third-party notices](THIRD_PARTY_NOTICES.md) and [Credits](CREDITS.md).
