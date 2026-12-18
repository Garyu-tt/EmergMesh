#include "emergmesh/live.hpp"

#include <algorithm>
#include <limits>
#include <set>
#include <stdexcept>

namespace emergmesh {
namespace {
struct InvalidJson final {};
class Reader {
public:
    explicit Reader(std::string_view input) : input_(input) {
        if (input.size() > GatewayBodyLimit) throw InvalidJson{};
    }
    void space() { while (pos_ < input_.size() && (input_[pos_] == ' ' || input_[pos_] == '\n' || input_[pos_] == '\r' || input_[pos_] == '\t')) ++pos_; }
    bool take(char c) { space(); if (pos_ < input_.size() && input_[pos_] == c) { ++pos_; return true; } return false; }
    void need(char c) { if (!take(c)) throw InvalidJson{}; }
    bool end() { space(); return pos_ == input_.size(); }
    std::string string() {
        need('"'); std::string value;
        while (pos_ < input_.size()) {
            unsigned char c = static_cast<unsigned char>(input_[pos_++]);
            if (c == '"') return value;
            if (c == '\\') {
                if (pos_ == input_.size()) throw InvalidJson{};
                c = static_cast<unsigned char>(input_[pos_++]);
                switch (c) {
                case '"': case '\\': case '/': break;
                case 'b': c = '\b'; break; case 'f': c = '\f'; break;
                case 'n': c = '\n'; break; case 'r': c = '\r'; break; case 't': c = '\t'; break;
                case 'u': {
                    unsigned code = 0;
                    for (int i = 0; i < 4; ++i) {
                        if (pos_ == input_.size()) throw InvalidJson{};
                        const char h = input_[pos_++];
                        code <<= 4;
                        if (h >= '0' && h <= '9') code |= static_cast<unsigned>(h - '0');
                        else if (h >= 'a' && h <= 'f') code |= static_cast<unsigned>(h - 'a' + 10);
                        else if (h >= 'A' && h <= 'F') code |= static_cast<unsigned>(h - 'A' + 10);
                        else throw InvalidJson{};
                    }
                    // This contract contains ASCII field names, reasons and IDs only.
                    if (code > 0x7f) throw InvalidJson{};
                    c = static_cast<unsigned char>(code); break;
                }
                default: throw InvalidJson{};
                }
            } else if (c < 0x20 || c > 0x7f) throw InvalidJson{};
            value.push_back(static_cast<char>(c));
            if (value.size() > 96) throw InvalidJson{};
        }
        throw InvalidJson{};
    }
    bool boolean() {
        space();
        if (input_.substr(pos_, 4) == "true") { pos_ += 4; return true; }
        if (input_.substr(pos_, 5) == "false") { pos_ += 5; return false; }
        throw InvalidJson{};
    }
    std::uint64_t epoch() {
        space(); const auto start = pos_; std::uint64_t value = 0;
        while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9') {
            if (pos_ - start >= 16) throw InvalidJson{};
            value = value * 10 + static_cast<unsigned>(input_[pos_++] - '0');
            if (value > 9007199254740991ull) throw InvalidJson{};
        }
        if (pos_ == start || (pos_ - start > 1 && input_[start] == '0')) throw InvalidJson{};
        return value;
    }
    static bool id(std::string_view value) {
        const auto alnum = [](char c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'); };
        return !value.empty() && value.size() <= 96 && alnum(value.front()) &&
            std::all_of(value.begin(), value.end(), [&](char c) { return alnum(c) || c == '_' || c == '-' || c == '.'; });
    }
    Workspace workspace() {
        need('{'); Workspace result; unsigned fields = 0;
        do {
            const auto key = string(); need(':'); unsigned bit = 0;
            if (key == "workspaceId") { bit = 1; result.id = string(); if (!id(result.id)) throw InvalidJson{}; }
            else if (key == "epoch") { bit = 2; result.epoch = epoch(); }
            else if (key == "active") { bit = 4; result.desiredActive = boolean(); }
            else throw InvalidJson{};
            if (fields & bit) throw InvalidJson{};
            fields |= bit;
        } while (take(','));
        need('}'); if (fields != 7) throw InvalidJson{}; return result;
    }
    std::vector<Workspace> workspaces() {
        need('['); std::vector<Workspace> result; std::set<std::string> ids;
        if (!take(']')) {
            do {
                if (result.size() == GatewayWorkspaceLimit) throw InvalidJson{};
                auto item = workspace();
                if (!ids.insert(item.id).second) throw InvalidJson{};
                result.push_back(std::move(item));
            } while (take(','));
            need(']');
        }
        // The gateway promises sorted rows. Do not paper over a drifted contract.
        if (!std::is_sorted(result.begin(), result.end(), [](const auto& a, const auto& b) { return a.id < b.id; })) throw InvalidJson{};
        return result;
    }
private:
    std::string_view input_; std::size_t pos_ = 0;
};
}
GatewayProjection decodeR05List(std::string_view json) {
    GatewayProjection result;
    try {
        Reader reader(json); reader.need('{'); unsigned fields = 0;
        do {
            const auto key = reader.string(); reader.need(':'); unsigned bit = 0;
            if (key == "ok") { bit = 1; result.ok = reader.boolean(); }
            else if (key == "workspaces") { bit = 2; result.workspaces = reader.workspaces(); }
            else if (key == "reason") { bit = 4; result.error = reader.string(); }
            else throw InvalidJson{};
            if (fields & bit) throw InvalidJson{};
            fields |= bit;
        } while (reader.take(','));
        reader.need('}'); if (!reader.end()) throw InvalidJson{};
        if (result.ok) { if (fields != 3) throw InvalidJson{}; }
        else if (fields != 5 || (result.error != "denied" && result.error != "unavailable" && result.error != "invalid_request")) throw InvalidJson{};
    } catch (const InvalidJson&) {
        result = {}; result.error = json.size() > GatewayBodyLimit ? "response_too_large" : "invalid_response";
    }
    return result;
}
}
