// SPDX-License-Identifier: GPL-2.0-only
#include <emergmesh/topology_view.hpp>

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <fstream>
#include <iomanip>
#include <locale>
#include <map>
#include <sstream>
#include <system_error>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace emergmesh {
namespace {
std::string lowerAscii(std::string text) {
    for (auto& ch : text) if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch + ('a' - 'A'));
    return text;
}
exoui::GraphStatus status(std::string_view value) {
    if (value == "online" || value == "connected" || value == "healthy" || value == "active") return exoui::GraphStatus::Online;
    if (value == "warning" || value == "degraded") return exoui::GraphStatus::Warning;
    if (value == "offline" || value == "disconnected") return exoui::GraphStatus::Offline;
    return exoui::GraphStatus::Unknown;
}
exoui::Icon deviceIcon(std::string_view value) {
    if (value == "server" || value == "proxmox" || value == "node") return exoui::Icon::Server;
    if (value == "vm" || value == "virtual") return exoui::Icon::Layers;
    if (value == "container") return exoui::Icon::Box;
    if (value == "phone" || value == "mobile") return exoui::Icon::Phone;
    if (value == "storage") return exoui::Icon::Storage;
    if (value == "gateway" || value == "router") return exoui::Icon::Router;
    return exoui::Icon::Monitor;
}
std::string demoSegment(std::string_view address) {
    std::array<unsigned, 4> octets{};
    std::size_t offset = 0;
    for (std::size_t i = 0; i < octets.size(); ++i) {
        const auto end = address.find('.', offset);
        const auto part = address.substr(offset, end == std::string_view::npos ? address.size() - offset : end - offset);
        const auto converted = std::from_chars(part.data(), part.data() + part.size(), octets[i]);
        if (part.empty() || converted.ec != std::errc{} || converted.ptr != part.data() + part.size() || octets[i] > 255 || (i < 3 && end == std::string_view::npos) || (i == 3 && end != std::string_view::npos)) return {};
        offset = end + 1;
    }
    return std::to_string(octets[0]) + "." + std::to_string(octets[1]) + "." + std::to_string(octets[2]) + ".0/24";
}
std::string contextName(std::string_view context) {
    // Two independent deterministic accumulators keep filenames bounded. The full
    // exact context is also inside the file and must match before any layout load.
    // These are not credential hashes or an authorization/security primitive.
    std::uint64_t first = 14695981039346656037ull, second = 7809847782465536322ull;
    for (unsigned char ch : context) { first = (first ^ ch) * 1099511628211ull; second = (second ^ static_cast<unsigned>(ch + 1)) * 14029467366897019727ull; }
    std::ostringstream stream;
    stream << "topology-" << std::hex << std::setfill('0') << std::setw(16) << first << std::setw(16) << second << ".layout";
    return stream.str();
}
}

TopologyView::TopologyView(std::filesystem::path profileDirectory) : profileDirectory_(std::move(profileDirectory)) { attachCallbacks(); }
void TopologyView::attachCallbacks() {
    graph_.onLayoutChanged([this] { dirty_ = true; });
    graph_.onSelect([this](std::string_view id) { const auto callback = selection_; if (callback) callback(id); });
    graph_.setGroupCountFormatter([](std::size_t count) { return std::to_string(count) + " узлов"; });
}
void TopologyView::setProfileDirectory(std::filesystem::path directory) {
    if (profileDirectory_ == directory) return;
    profileDirectory_ = std::move(directory); context_.clear(); layoutFile_.clear(); revision_ = ~std::uint64_t{0};
}
bool TopologyView::update(const Snapshot& snapshot, std::string_view contextKey, std::string* warning) {
    if (warning) warning->clear();
    const std::string key = (snapshot.mode == Mode::Demo ? "demo:" : "live:") + std::string(contextKey);
    if (context_ == key && instance_ == snapshot.instanceId && principal_ == snapshot.persona.id && revision_ == snapshot.revision) return false;
    const bool contextChanged = context_ != key;
    if (contextChanged) {
        std::string saveError;
        if (dirty_ && !save(&saveError) && warning) *warning = saveError;
        graph_ = exoui::GraphView{}; attachCallbacks();
        context_ = key;
        layoutFile_ = profileDirectory_.empty() ? std::filesystem::path{} : profileDirectory_ / "topology" / contextName(key);
        dirty_ = false;
    }
    graph_.setDocument(project(snapshot));
    instance_ = snapshot.instanceId; principal_ = snapshot.persona.id; revision_ = snapshot.revision;
    if (contextChanged) {
        std::string loadError;
        if (!load(&loadError) && warning && !loadError.empty()) *warning = loadError;
    }
    return true;
}
exoui::GraphView& TopologyView::graph() noexcept { return graph_; }
const exoui::GraphView& TopologyView::graph() const noexcept { return graph_; }
void TopologyView::onSelect(std::function<void(std::string_view)> callback) { selection_ = std::move(callback); }
bool TopologyView::dirty() const noexcept { return dirty_; }
const std::filesystem::path& TopologyView::layoutFile() const noexcept { return layoutFile_; }

exoui::GraphDocument TopologyView::project(const Snapshot& snapshot) {
    exoui::GraphDocument result;
    result.nodes.reserve(snapshot.devices.size()); result.links.reserve(snapshot.connections.size());
    std::map<std::string, std::string> organizations, departments;
    for (const auto& org : snapshot.organizations) organizations[org.id] = org.name;
    for (const auto& department : snapshot.departments) departments[department.organizationId + "/" + department.id] = department.name;
    for (const auto& device : snapshot.devices) {
        exoui::GraphNode node;
        node.id = device.id; node.label = device.name; node.secondary = device.platform;
        node.icon = deviceIcon(device.kind); node.status = status(device.status);
        node.searchText = device.address + " " + device.location + " " + device.model;
        for (const auto& tag : device.tags) node.searchText += " " + tag;
        const auto orgId = device.organizationId.empty() ? "__none__" : device.organizationId;
        const auto departmentId = device.organizationId + "/" + device.departmentId;
        node.groups.push_back({"organization", orgId, organizations.contains(device.organizationId) ? organizations.at(device.organizationId) : device.organizationId.empty() ? "Организация не указана" : device.organizationId});
        node.groups.push_back({"department", departmentId, departments.contains(departmentId) ? departments.at(departmentId) : device.departmentId.empty() ? "Подразделение не указано" : device.departmentId});
        node.groups.push_back({"site", device.location.empty() ? "__none__" : device.location, device.location.empty() ? "Площадка не указана" : device.location});
        // The current transport contract has no authoritative CIDR field. In
        // Live, an address alone is insufficient to infer a subnet/netmask.
        const auto segment = snapshot.mode == Mode::Demo ? demoSegment(device.address) : std::string{};
        node.groups.push_back({"subnet", segment.empty() ? "__unknown__" : segment, segment.empty() ? "Подсеть не сообщена" : "Демосегмент " + segment});
        result.nodes.push_back(std::move(node));
    }
    if (snapshot.mode == Mode::Demo) {
        // Retain the accepted 0.5.0 starting composition. Live uses service order;
        // this ordering never inserts resources absent from the authorized model.
        static constexpr std::array<std::string_view, 15> order{{"pve-core", "ws-anna", "mesh-gateway", "ws-daniel", "research-node", "dev-build", "ws-irina", "lxc-dev", "storage", "phone-anna", "ws-eva", "ws-max", "vm-anna", "vm-stage", "ipmi-node"}};
        const auto rank = [&](const exoui::GraphNode& node) { return std::find(order.begin(), order.end(), node.id) - order.begin(); };
        std::stable_sort(result.nodes.begin(), result.nodes.end(), [&](const auto& a, const auto& b) { return rank(a) < rank(b); });
    }
    for (const auto& connection : snapshot.connections) {
        exoui::GraphLink link;
        link.id = connection.id; link.source = connection.source; link.target = connection.target;
        link.label = connection.protocol; link.status = status(connection.status);
        const auto protocol = lowerAscii(connection.protocol);
        if (protocol.find("relay") != std::string::npos) link.type = exoui::GraphLinkType::Relay;
        else if (protocol.find("tunnel") != std::string::npos || protocol.find("vpn") != std::string::npos || protocol.find("wireguard") != std::string::npos) link.type = exoui::GraphLinkType::Tunnel;
        else if (protocol.find("wifi") != std::string::npos || protocol.find("wi-fi") != std::string::npos || protocol.find("wlan") != std::string::npos) link.type = exoui::GraphLinkType::Wireless;
        else if (protocol == "" || protocol.find("direct") != std::string::npos || protocol == "lan" || protocol == "ethernet" || protocol == "tcp" || protocol == "quic") link.type = exoui::GraphLinkType::Direct;
        else link.type = exoui::GraphLinkType::Other;
        if (connection.latency >= 0) link.latencyMs = connection.latency;
        // Connection.bandwidth is channel capacity in the existing model, not an
        // actual throughput sample. Do not relabel it as measured throughput.
        result.links.push_back(std::move(link));
    }
    return result;
}
bool TopologyView::load(std::string* error) {
    if (error) error->clear();
    if (layoutFile_.empty()) return true;
    std::error_code ec;
    if (!std::filesystem::exists(layoutFile_, ec)) {
        if (ec && error) *error = "Не удалось проверить сохранённую топологию: " + ec.message();
        return !ec;
    }
    const auto size = std::filesystem::file_size(layoutFile_, ec);
    if (ec || size > 16u * 1024u * 1024u) { if (error) *error = "Некорректный размер сохранённой топологии"; return false; }
    std::ifstream input(layoutFile_, std::ios::binary);
    std::string contents(static_cast<std::size_t>(size), '\0');
    if (!input.read(contents.data(), static_cast<std::streamsize>(contents.size()))) { if (error) *error = "Не удалось прочитать сохранённую топологию"; return false; }
    std::istringstream parser(contents); parser.imbue(std::locale::classic());
    std::string magic, scope; unsigned version{};
    if (!(parser >> magic >> version >> std::quoted(scope)) || magic != "EMERGMESH_TOPOLOGY" || version != 1 || scope != context_) {
        if (error) *error = "Сохранённая топология принадлежит другому контексту или повреждена";
        return false;
    }
    std::string layout((std::istreambuf_iterator<char>(parser)), std::istreambuf_iterator<char>());
    if (!graph_.restoreLayout(layout, error)) return false;
    dirty_ = false; return true;
}
bool TopologyView::save(std::string* error) {
    if (error) error->clear();
    if (!dirty_ || layoutFile_.empty()) return true;
    std::error_code ec; std::filesystem::create_directories(layoutFile_.parent_path(), ec);
    if (ec) { if (error) *error = "Не удалось создать каталог топологии: " + ec.message(); return false; }
    std::ostringstream output; output.imbue(std::locale::classic());
    output << "EMERGMESH_TOPOLOGY 1\n" << std::quoted(context_) << '\n' << graph_.serializeLayout();
    const auto contents = output.str();
    if (contents.size() > 16u * 1024u * 1024u) { if (error) *error = "Сохранённая топология превышает допустимый размер"; return false; }
    static std::atomic_uint64_t serial{};
    auto temporary = layoutFile_;
    temporary += ".tmp-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()) + "-" + std::to_string(++serial);
    {
        std::ofstream file(temporary, std::ios::binary | std::ios::trunc);
        file.write(contents.data(), static_cast<std::streamsize>(contents.size())); file.flush();
        if (!file) { if (error) *error = "Не удалось записать топологию"; file.close(); std::filesystem::remove(temporary, ec); return false; }
    }
#ifdef _WIN32
    if (!MoveFileExW(temporary.c_str(), layoutFile_.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        if (error) *error = "Не удалось атомарно заменить сохранённую топологию (" + std::to_string(GetLastError()) + ")";
        std::filesystem::remove(temporary, ec); return false;
    }
#else
    std::filesystem::rename(temporary, layoutFile_, ec);
    if (ec) { if (error) *error = "Не удалось атомарно заменить сохранённую топологию: " + ec.message(); std::filesystem::remove(temporary, ec); return false; }
#endif
    dirty_ = false; return true;
}

} // namespace emergmesh
