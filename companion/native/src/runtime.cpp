#include "emergmesh/core.hpp"

#include <utility>

namespace emergmesh {

// Transport selection is the composition layer. The permission/projection
// core does not depend on either transport factory or demonstration fixtures.
struct Core::Impl { Mode mode; Role role; Clock clock; std::unique_ptr<ITransport> transport; };
Core::Core(Mode mode, Role role, Clock clock) : impl_(std::make_unique<Impl>()) {
    impl_->mode = mode; impl_->role = role; impl_->clock = std::move(clock);
    impl_->transport = mode == Mode::Demo ? makeDemoTransport(impl_->clock) : makeDisconnectedTransport();
}
Core::~Core() = default;
Core::Core(Core&&) noexcept = default;
Core& Core::operator=(Core&&) noexcept = default;
Snapshot Core::snapshot() { return impl_->transport->snapshot(impl_->role); }
Result Core::execute(const Command& command) { return impl_->transport->execute(impl_->role, command); }
bool Core::can(std::string_view action, std::string_view target) const { return impl_->transport->can(impl_->role, action, target); }
void Core::setRole(Role role) { impl_->role = role; }
void Core::setMode(Mode mode) { if (impl_->mode == mode) return; impl_->mode = mode; impl_->transport = mode == Mode::Demo ? makeDemoTransport(impl_->clock) : makeDisconnectedTransport(); }
Role Core::role() const noexcept { return impl_->role; }
Mode Core::mode() const noexcept { return impl_->mode; }

} // namespace emergmesh
