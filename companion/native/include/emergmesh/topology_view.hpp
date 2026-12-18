// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <emergmesh/core.hpp>
#include <exoui/graph.hpp>

#include <filesystem>
#include <functional>
#include <string>
#include <string_view>

namespace emergmesh {

// App-only model/permission projection and local persistence. ExoUI never reads
// the Snapshot, profile files, endpoint, principal or operating-system settings.
class TopologyView final {
public:
    explicit TopologyView(std::filesystem::path profileDirectory = {});
    void setProfileDirectory(std::filesystem::path profileDirectory);
    // contextKey must include Demo/Live, endpoint identity (Live) and principal.
    // It is local layout identity only, never a source of authorization.
    bool update(const Snapshot& snapshot, std::string_view contextKey,
                std::string* warning = nullptr);
    exoui::GraphView& graph() noexcept;
    const exoui::GraphView& graph() const noexcept;
    void onSelect(std::function<void(std::string_view)> callback);
    bool save(std::string* error = nullptr);
    bool dirty() const noexcept;
    const std::filesystem::path& layoutFile() const noexcept;

    static exoui::GraphDocument project(const Snapshot& snapshot);
private:
    void attachCallbacks();
    bool load(std::string* error);
    std::filesystem::path profileDirectory_, layoutFile_;
    std::string context_, instance_, principal_;
    std::uint64_t revision_{~std::uint64_t{0}};
    exoui::GraphView graph_;
    bool dirty_{};
    std::function<void(std::string_view)> selection_;
};

} // namespace emergmesh
