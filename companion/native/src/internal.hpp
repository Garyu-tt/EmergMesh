#pragma once
#include "emergmesh/core.hpp"
#include <map>
#include <mutex>

namespace emergmesh::detail {
struct Receipt { std::string fingerprint; Result result; };
struct Model {
    Snapshot state;
    std::map<Role, Principal> principals;
    std::map<std::string, std::uint64_t> generations;
    std::map<std::string, Receipt> receipts;
    std::uint64_t sequence = 0;
};
using ReadAdapter = std::function<Result(const Principal&, const Device&, const Command&, std::int64_t)>;
Model demoModel();
Snapshot project(Model& model, Role role, std::int64_t now);
Result dispatch(Model& model, Role role, const Command& command, std::int64_t now, const ReadAdapter& adapter);
bool modelCan(Model& model, Role role, std::string_view action, std::string_view target, std::int64_t now);
std::int64_t systemMilliseconds();
std::string newInstanceId();
std::string normalizeAction(std::string_view action);
} // namespace emergmesh::detail
