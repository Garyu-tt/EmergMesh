// SPDX-License-Identifier: GPL-2.0-only
#include <emergmesh/topology_view.hpp>

#include <chrono>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>

namespace {
int checks{}, failures{};
void check(bool value, const char* message) {
    ++checks; if (!value) { ++failures; std::cerr << "FAIL: " << message << '\n'; }
}
bool close(exoui::Point a, exoui::Point b) { return std::abs(a.x - b.x) < .001f && std::abs(a.y - b.y) < .001f; }
emergmesh::Snapshot sample(emergmesh::Mode mode = emergmesh::Mode::Demo) {
    emergmesh::Snapshot result; result.mode = mode; result.connected = true; result.revision = 1; result.instanceId = "isolated-fixture"; result.persona.id = "operator";
    result.organizations.push_back({"org", "Organization", "Org", "", "active"});
    result.departments.push_back({"team", "Development", "org", "operator"});
    for (int i = 0; i < 3; ++i) {
        emergmesh::Device device; device.id = "device-" + std::to_string(i); device.name = "Workstation " + std::to_string(i);
        device.organizationId = "org"; device.departmentId = "team"; device.platform = "Windows"; device.status = i ? "online" : "offline";
        device.address = "192.0.2." + std::to_string(i + 1); device.location = "Isolated test site";
        result.devices.push_back(std::move(device));
    }
    result.connections.push_back({"link", "device-0", "device-1", "online", "WireGuard", 12, 1000});
    return result;
}
std::string read(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary); return {std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()};
}
void projection() {
    const auto demo = emergmesh::TopologyView::project(sample());
    check(demo.nodes.size() == 3 && demo.links.size() == 1, "projects only provided devices and links");
    check(demo.nodes[0].groups.size() == 4, "all four grouping dimensions available");
    check(demo.nodes[0].groups[0].label == "Organization" && demo.nodes[0].groups[1].label == "Development", "resolves organization/department labels");
    check(demo.nodes[0].groups[2].label == "Isolated test site", "site uses actual provided location");
    check(demo.nodes[0].groups[3].label == "Демосегмент 192.0.2.0/24", "synthetic IPv4 /24 grouping explicitly labelled demo");
    check(demo.links[0].type == exoui::GraphLinkType::Tunnel && demo.links[0].latencyMs == 12., "connection type and available latency preserved");
    check(!demo.links[0].throughputMbps, "channel capacity is not relabelled measured throughput");
    auto live = sample(emergmesh::Mode::Live); live.connections[0].latency = -1;
    const auto actual = emergmesh::TopologyView::project(live);
    check(actual.nodes[0].groups[3].label == "Подсеть не сообщена", "Live address does not invent subnet mask");
    check(!actual.links[0].latencyMs && !actual.links[0].throughputMbps, "missing actual measurements remain absent");
    live.devices.clear(); live.connections.clear();
    const auto empty = emergmesh::TopologyView::project(live);
    check(empty.nodes.empty() && empty.links.empty(), "empty live inventory never becomes demo topology");
}
void persistence(const std::filesystem::path& root) {
    emergmesh::TopologyView first(root);
    auto snapshot = sample(); std::string warning;
    check(first.update(snapshot, "demo:operator", &warning) && warning.empty(), "initial context prepares isolated layout");
    first.graph().setViewport({0.f, 0.f, 1000.f, 600.f});
    first.graph().setPosition("device-1", {721.125f, -39.5f});
    const auto position = *first.graph().position("device-1");
    check(first.dirty(), "manual placement marks app settings dirty");
    check(first.save(&warning) && warning.empty() && !first.dirty(), "atomically saves user layout");
    first.graph().zoomAt({400.f, 260.f}, 1.15f);
    check(first.dirty(), "toolbar zoom marks view settings dirty");
    first.save(); first.graph().fit();
    check(first.dirty(), "fit marks changed viewport settings dirty");
    first.save();
    const auto file = first.layoutFile();
    check(std::filesystem::exists(file), "layout file created beneath own profile");
    check(file.parent_path() == root / "topology", "file path bounded to dedicated topology directory");
    check(!first.update(snapshot, "demo:operator", &warning), "unchanged snapshots do not rebuild graph or reset gestures");
    const auto before = read(file);
    check(before.find("Workstation") == std::string::npos && before.find("192.0.2") == std::string::npos, "layout contains no device labels/addresses/credentials");
    emergmesh::TopologyView second(root);
    check(second.update(snapshot, "demo:operator", &warning) && warning.empty(), "same context reloads layout");
    second.graph().setViewport({0.f, 0.f, 800.f, 500.f});
    check(close(*second.graph().position("device-1"), position), "first viewport after restore preserves manual coordinates");
    second.graph().setVisibleIds(std::vector<std::string>{"device-0"});
    second.graph().setVisibleIds(std::nullopt);
    check(close(*second.graph().position("device-1"), position), "UI filter does not destroy stored node placement");
    snapshot.revision = 2; snapshot.devices[1].status = "warning";
    check(second.update(snapshot, "demo:operator", &warning), "new snapshot revision updates actual state");
    check(close(*second.graph().position("device-1"), position), "telemetry refresh retains manual layout");
    auto live = sample(emergmesh::Mode::Live);
    second.update(live, "demo:operator", &warning); second.graph().setViewport({0.f, 0.f, 1000.f, 600.f});
    check(second.layoutFile() != file, "Demo and Live layout namespaces are isolated even with same caller key");
    check(!close(*second.graph().position("device-1"), position), "Demo positions are not loaded into Live");
    check(second.save(&warning), "Live test context saves separately");
    check(read(file) == before, "Live save leaves Demo layout unchanged");
    second.update(snapshot, "other-operator", &warning); second.graph().setViewport({0.f, 0.f, 1000.f, 600.f});
    check(second.layoutFile() != file && !close(*second.graph().position("device-1"), position), "different principal is isolated");
    check(std::filesystem::directory_iterator(root / "topology") != std::filesystem::directory_iterator{}, "profile files remain available");
    {
        std::ofstream corrupt(file, std::ios::binary | std::ios::trunc);
        corrupt << "EMERGMESH_TOPOLOGY 1\n\"different-scope\"\nEXOUI_GRAPH_LAYOUT 1\nV \"\" 1 0 0\nEND\n";
    }
    const auto corruptBytes = read(file);
    emergmesh::TopologyView third(root);
    third.update(snapshot, "demo:operator", &warning);
    check(!warning.empty(), "wrong context in file is rejected with a warning");
    third.graph().setViewport({0.f, 0.f, 1000.f, 600.f}); third.save();
    check(read(file) == corruptBytes, "failed load does not rewrite corrupt input");
    check(!close(*third.graph().position("device-1"), position), "foreign context cannot inject remembered positions");
}
}

int main() {
    const auto root = std::filesystem::temp_directory_path() / ("emergmesh-topology-fixture-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    try { projection(); persistence(root); }
    catch (const std::exception& error) { ++failures; std::cerr << "Unexpected fixture failure: " << error.what() << '\n'; }
    std::error_code ec; std::filesystem::remove_all(root, ec);
    std::cout << "EmergMesh topology: " << checks << " checks, " << failures << " failures\n";
    return failures ? 1 : 0;
}
