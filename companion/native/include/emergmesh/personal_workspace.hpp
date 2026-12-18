// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include "emergmesh/core.hpp"

namespace emergmesh {

// Presentation of the currently supported, read-only R05 contract. This is
// neither a device registry nor a lifecycle/session authority.
enum class PersonalWorkspaceStatus {
    NeedsSource, SignedOut, Checking, Empty, Single, Multiple,
    Denied, CredentialRequired, Unavailable
};
struct PersonalWorkspaceView {
    PersonalWorkspaceStatus status = PersonalWorkspaceStatus::SignedOut;
    bool authorized = false;
    bool canStop = false;
    std::string title, message;
    std::vector<Workspace> workspaces;
};

PersonalWorkspaceView personalWorkspaceView(const Snapshot& snapshot,
    bool sourceConfigured, bool connectionRequested);
std::string_view personalWorkspaceStatusName(PersonalWorkspaceStatus status);

// The caller obtains these facts from one saved profile and its exact endpoint
// credential. A UI role, Demo profile or test invocation cannot start Live I/O.
bool shouldResumePersonalSource(Mode savedMode, bool sourceConfigured,
    bool credentialPresent, bool automatedRun = false) noexcept;

} // namespace emergmesh
