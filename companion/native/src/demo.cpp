// Synthetic fixture port of EmergMesh Companion web 0.3.0. No live inventory.
#include "emergmesh/core.hpp"
#include "internal.hpp"
#include <algorithm>
#include <mutex>
#include <utility>

namespace emergmesh::detail {
Model demoModel() {
    Model model; auto& data = model.state; data.mode = Mode::Demo; data.connected = true;
    data.instanceId = newInstanceId(); data.revision = 1;
    { Organization value;
      value.id = "orion";
      value.name = "Orion Systems";
      value.shortName = "ORION";
      value.location = "Киев · распределённая команда";
      value.status = "online";
      data.organizations.push_back(std::move(value)); }
    { Organization value;
      value.id = "northstar";
      value.name = "Northstar Lab";
      value.shortName = "NORTHSTAR";
      value.location = "Львов · исследовательская лаборатория";
      value.status = "online";
      data.organizations.push_back(std::move(value)); }
    { Department value;
      value.id = "engineering";
      value.name = "Разработка";
      value.organizationId = "orion";
      value.leadId = "daniel";
      data.departments.push_back(std::move(value)); }
    { Department value;
      value.id = "operations";
      value.name = "Инфраструктура";
      value.organizationId = "orion";
      value.leadId = "alex";
      data.departments.push_back(std::move(value)); }
    { Department value;
      value.id = "design";
      value.name = "Дизайн";
      value.organizationId = "orion";
      value.leadId = "irina";
      data.departments.push_back(std::move(value)); }
    { Department value;
      value.id = "research";
      value.name = "Исследования";
      value.organizationId = "northstar";
      value.leadId = "mark";
      data.departments.push_back(std::move(value)); }
    { Person value;
      value.id = "alex";
      value.name = "Алексей Волков";
      value.initials = "АВ";
      value.title = "Администратор инфраструктуры";
      value.role = Role::Admin;
      value.roles = {Role::Admin};
      value.organizationId = "orion";
      value.departmentId = "operations";
      value.status = "online";
      value.email = "alex@example.test";
      value.schedule = "09:00 — 18:00";
      value.location = "Киев";
      value.ownerId = "alex";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "maria";
      value.name = "Мария Коваленко";
      value.initials = "МК";
      value.title = "Руководитель компании";
      value.role = Role::Manager;
      value.roles = {Role::Manager};
      value.organizationId = "orion";
      value.departmentId = "operations";
      value.status = "online";
      value.email = "maria@example.test";
      value.schedule = "09:00 — 18:00";
      value.location = "Киев";
      value.ownerId = "maria";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "daniel";
      value.name = "Даниил Левченко";
      value.initials = "ДЛ";
      value.title = "Тимлидер разработки";
      value.role = Role::Lead;
      value.roles = {Role::Lead};
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "online";
      value.email = "daniel@example.test";
      value.schedule = "10:00 — 19:00";
      value.location = "Удалённо";
      value.ownerId = "daniel";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "anna";
      value.name = "Анна Мельник";
      value.initials = "АМ";
      value.title = "Инженер интерфейсов";
      value.role = Role::Employee;
      value.roles = {Role::Employee};
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "online";
      value.email = "anna@example.test";
      value.schedule = "10:00 — 19:00";
      value.location = "Львов";
      value.ownerId = "anna";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "max";
      value.name = "Максим Бондарь";
      value.initials = "МБ";
      value.title = "Backend-разработчик";
      value.role = Role::Employee;
      value.roles = {Role::Employee};
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "busy";
      value.email = "max@example.test";
      value.schedule = "10:00 — 19:00";
      value.location = "Удалённо";
      value.ownerId = "max";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "irina";
      value.name = "Ирина Савчук";
      value.initials = "ИС";
      value.title = "Дизайнер продукта";
      value.role = Role::Lead;
      value.roles = {Role::Lead};
      value.organizationId = "orion";
      value.departmentId = "design";
      value.status = "away";
      value.email = "irina@example.test";
      value.schedule = "09:00 — 18:00";
      value.location = "Киев";
      value.ownerId = "irina";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "oleg";
      value.name = "Олег Ткаченко";
      value.initials = "ОТ";
      value.title = "Инженер платформы";
      value.role = Role::Employee;
      value.roles = {Role::Employee};
      value.organizationId = "orion";
      value.departmentId = "operations";
      value.status = "online";
      value.email = "oleg@example.test";
      value.schedule = "08:00 — 17:00";
      value.location = "Киев";
      value.ownerId = "oleg";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "mark";
      value.name = "Марк Шевченко";
      value.initials = "МШ";
      value.title = "Руководитель лаборатории";
      value.role = Role::Manager;
      value.roles = {Role::Manager};
      value.organizationId = "northstar";
      value.departmentId = "research";
      value.status = "online";
      value.email = "mark@example.test";
      value.schedule = "09:00 — 18:00";
      value.location = "Львов";
      value.ownerId = "mark";
      data.people.push_back(std::move(value)); }
    { Person value;
      value.id = "eva";
      value.name = "Ева Романенко";
      value.initials = "ЕР";
      value.title = "Исследователь";
      value.role = Role::Employee;
      value.roles = {Role::Employee};
      value.organizationId = "northstar";
      value.departmentId = "research";
      value.status = "offline";
      value.email = "eva@example.test";
      value.schedule = "10:00 — 19:00";
      value.location = "Удалённо";
      value.ownerId = "eva";
      data.people.push_back(std::move(value)); }
    { Device value;
      value.id = "ws-anna";
      value.name = "Рабочая станция Анны";
      value.kind = "workstation";
      value.platform = "Windows 11";
      value.ownerId = "anna";
      value.departmentId = "engineering";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 24;
      value.memory = 52;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.20.43";
      value.location = "Киев · основная площадка";
      value.tags = {"Основное", "Разработка"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"anna"};
      value.version = 1;
      value.adapter = "Windows 11";
      value.model = "ThinkStation P3";
      value.osVersion = "Windows 11 Pro · 24H2";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"ws-anna-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"ws-anna-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "vm-anna";
      value.name = "Среда разработки Анны";
      value.kind = "vm";
      value.platform = "Ubuntu 24.04";
      value.ownerId = "anna";
      value.departmentId = "engineering";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 18;
      value.memory = 41;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.20.36";
      value.location = "Виртуальный кластер";
      value.tags = {"Разработка", "Linux"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"anna"};
      value.version = 1;
      value.adapter = "QEMU/KVM";
      value.model = "8 vCPU · 16 ГБ";
      value.osVersion = "Ubuntu 24.04";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"vm-anna-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"vm-anna-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "ws-daniel";
      value.name = "Рабочая станция Даниила";
      value.kind = "workstation";
      value.platform = "Windows 11";
      value.ownerId = "daniel";
      value.departmentId = "engineering";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 36;
      value.memory = 63;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.20.30";
      value.location = "Киев · основная площадка";
      value.tags = {"Разработка"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"daniel"};
      value.version = 1;
      value.adapter = "Windows 11";
      value.model = "ThinkPad P1";
      value.osVersion = "Windows 11";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"ws-daniel-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"ws-daniel-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "ws-max";
      value.name = "Рабочая станция Максима";
      value.kind = "workstation";
      value.platform = "Fedora 41";
      value.ownerId = "max";
      value.departmentId = "engineering";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 42;
      value.memory = 58;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.20.175";
      value.location = "Киев · основная площадка";
      value.tags = {"Разработка"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"max"};
      value.version = 1;
      value.adapter = "Fedora 41";
      value.model = "Framework Laptop";
      value.osVersion = "Fedora 41";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"ws-max-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"ws-max-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "dev-build";
      value.name = "Сборочный сервер";
      value.kind = "server";
      value.platform = "Debian 13";
      value.ownerId = "daniel";
      value.departmentId = "engineering";
      value.organizationId = "orion";
      value.status = "warning";
      value.cpu = 87;
      value.memory = 78;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.20.22";
      value.location = "Киев · основная площадка";
      value.tags = {"CI / CD", "Высокая нагрузка"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"daniel"};
      value.version = 1;
      value.adapter = "EmergMesh";
      value.model = "AMD EPYC · 64 ГБ";
      value.osVersion = "Debian 13";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"dev-build-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"dev-build-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "lxc-dev";
      value.name = "Контейнер разработки";
      value.kind = "container";
      value.platform = "Alpine Linux";
      value.ownerId = "max";
      value.departmentId = "engineering";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 8;
      value.memory = 23;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.20.41";
      value.location = "Киев · основная площадка";
      value.tags = {"Разработка"};
      value.capabilities = {"overview", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"max"};
      value.version = 1;
      value.adapter = "LXC";
      value.model = "4 vCPU · 4 ГБ";
      value.osVersion = "Alpine Linux";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"lxc-dev-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"lxc-dev-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "pve-core";
      value.name = "Кластер Proxmox";
      value.kind = "server";
      value.platform = "Proxmox VE 8";
      value.ownerId = "alex";
      value.departmentId = "operations";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 32;
      value.memory = 61;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.10.151";
      value.location = "Киев · основная площадка";
      value.tags = {"Кластер", "Основной"};
      value.capabilities = {"overview", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"alex"};
      value.version = 1;
      value.adapter = "Proxmox";
      value.model = "2 × AMD EPYC · 256 ГБ";
      value.osVersion = "Proxmox VE 8";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"pve-core-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"pve-core-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "mesh-gateway";
      value.name = "Шлюз EmergMesh";
      value.kind = "server";
      value.platform = "Debian 13";
      value.ownerId = "alex";
      value.departmentId = "operations";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 14;
      value.memory = 28;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.10.138";
      value.location = "Киев · основная площадка";
      value.tags = {"Шлюз", "VPN"};
      value.capabilities = {"overview", "terminal", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"alex"};
      value.version = 1;
      value.adapter = "EmergMesh";
      value.model = "Mesh Gateway · 8 ГБ";
      value.osVersion = "Debian 13";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"mesh-gateway-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"mesh-gateway-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "storage";
      value.name = "Корпоративное хранилище";
      value.kind = "server";
      value.platform = "TrueNAS SCALE";
      value.ownerId = "oleg";
      value.departmentId = "operations";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 21;
      value.memory = 67;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.10.107";
      value.location = "Киев · основная площадка";
      value.tags = {"Инфраструктура"};
      value.capabilities = {"overview", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"oleg"};
      value.version = 1;
      value.adapter = "Linux";
      value.model = "24 ТБ · RAIDZ2";
      value.osVersion = "TrueNAS SCALE";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"storage-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"storage-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "ipmi-node";
      value.name = "Узел удалённого управления";
      value.kind = "server";
      value.platform = "IPMI 2.0";
      value.ownerId = "alex";
      value.departmentId = "operations";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = -1;
      value.memory = -1;
      value.disk = -1;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.10.28";
      value.location = "Киев · основная площадка";
      value.tags = {"Инфраструктура"};
      value.capabilities = {"overview", "desktop", "network", "journal", "settings"};
      value.assignedTo = {"alex"};
      value.version = 1;
      value.adapter = "IPMI";
      value.model = "BMC · management";
      value.osVersion = "IPMI 2.0";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"ipmi-node-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"ipmi-node-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "ws-irina";
      value.name = "Дизайн-станция Ирины";
      value.kind = "workstation";
      value.platform = "Windows 11";
      value.ownerId = "irina";
      value.departmentId = "design";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 29;
      value.memory = 57;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.10.160";
      value.location = "Киев · основная площадка";
      value.tags = {"Дизайн"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"irina"};
      value.version = 1;
      value.adapter = "Windows 11";
      value.model = "Studio Workstation";
      value.osVersion = "Windows 11";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"ws-irina-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"ws-irina-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "phone-anna";
      value.name = "Мобильное устройство Анны";
      value.kind = "mobile";
      value.platform = "Android 15";
      value.ownerId = "anna";
      value.departmentId = "engineering";
      value.organizationId = "orion";
      value.status = "online";
      value.cpu = 11;
      value.memory = 36;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.20.127";
      value.location = "Мобильная сеть";
      value.tags = {"Личное рабочее"};
      value.capabilities = {"overview", "desktop", "files", "resources", "network", "journal", "settings"};
      value.assignedTo = {"anna"};
      value.version = 1;
      value.adapter = "Android";
      value.model = "Pixel 8";
      value.osVersion = "Android 15";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"phone-anna-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"phone-anna-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "vm-stage";
      value.name = "Тестовое окружение";
      value.kind = "vm";
      value.platform = "Ubuntu 24.04";
      value.ownerId = "oleg";
      value.departmentId = "operations";
      value.organizationId = "orion";
      value.status = "offline";
      value.cpu = -1;
      value.memory = -1;
      value.disk = 43;
      value.latency = -1;
      value.uptime = "Недоступно";
      value.address = "10.24.10.154";
      value.location = "Киев · основная площадка";
      value.tags = {"Тестирование"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"oleg"};
      value.version = 1;
      value.adapter = "QEMU/KVM";
      value.model = "4 vCPU · 8 ГБ";
      value.osVersion = "Ubuntu 24.04";
      value.lastSeen = "18 мин назад";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"vm-stage-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"vm-stage-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "research-node";
      value.name = "Исследовательский узел";
      value.kind = "server";
      value.platform = "Ubuntu 24.04";
      value.ownerId = "mark";
      value.departmentId = "research";
      value.organizationId = "northstar";
      value.status = "online";
      value.cpu = 54;
      value.memory = 72;
      value.disk = 43;
      value.latency = 12;
      value.uptime = "12 д 4 ч";
      value.address = "10.24.10.222";
      value.location = "Львов · лаборатория";
      value.tags = {"Исследования"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"mark"};
      value.version = 1;
      value.adapter = "QEMU/KVM";
      value.model = "GPU compute · 128 ГБ";
      value.osVersion = "Ubuntu 24.04";
      value.lastSeen = "Только что";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"research-node-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"research-node-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Device value;
      value.id = "ws-eva";
      value.name = "Рабочая станция Евы";
      value.kind = "workstation";
      value.platform = "Windows 11";
      value.ownerId = "eva";
      value.departmentId = "research";
      value.organizationId = "northstar";
      value.status = "offline";
      value.cpu = -1;
      value.memory = -1;
      value.disk = 43;
      value.latency = -1;
      value.uptime = "Недоступно";
      value.address = "10.24.10.165";
      value.location = "Удалённо";
      value.tags = {"Исследования"};
      value.capabilities = {"overview", "desktop", "terminal", "files", "resources", "services", "network", "journal", "settings"};
      value.assignedTo = {"eva"};
      value.version = 1;
      value.adapter = "Windows 11";
      value.model = "Демонстрационное устройство";
      value.osVersion = "Windows 11";
      value.lastSeen = "18 мин назад";
      value.services.push_back(Service{"emergmesh-agent", "EmergMesh Agent", "Демонстрационная служба подключения", true});
      value.services.push_back(Service{"ssh", "Secure Shell", "Демонстрационный терминальный адаптер", true});
      value.services.push_back(Service{"backup", "Резервное копирование", "Синтетическое расписание копирования", false});
      value.logs.push_back(LogEntry{"ws-eva-log-1", "Сегодня, 14:42", "info", "Демонстрационные сведения об устройстве обновлены."});
      value.logs.push_back(LogEntry{"ws-eva-log-2", "Сегодня, 09:00", "info", "Загружен синтетический профиль устройства."});
      data.devices.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-1";
      value.source = "pve-core";
      value.target = "mesh-gateway";
      value.latency = 2;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-2";
      value.source = "pve-core";
      value.target = "storage";
      value.latency = 1;
      value.bandwidth = 10000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-3";
      value.source = "pve-core";
      value.target = "ipmi-node";
      value.latency = 1;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-4";
      value.source = "mesh-gateway";
      value.target = "ws-anna";
      value.latency = 12;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-5";
      value.source = "ws-anna";
      value.target = "vm-anna";
      value.latency = 4;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-6";
      value.source = "ws-anna";
      value.target = "phone-anna";
      value.latency = 18;
      value.bandwidth = 150;
      value.status = "online";
      value.protocol = "WireGuard";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-7";
      value.source = "ws-anna";
      value.target = "ws-daniel";
      value.latency = 8;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-8";
      value.source = "ws-daniel";
      value.target = "ws-max";
      value.latency = 10;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-9";
      value.source = "ws-daniel";
      value.target = "dev-build";
      value.latency = 3;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-10";
      value.source = "dev-build";
      value.target = "lxc-dev";
      value.latency = 1;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-11";
      value.source = "mesh-gateway";
      value.target = "ws-irina";
      value.latency = 11;
      value.bandwidth = 1000;
      value.status = "online";
      value.protocol = "WireGuard · LAN";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-12";
      value.source = "pve-core";
      value.target = "vm-stage";
      value.latency = 0;
      value.bandwidth = 0;
      value.status = "offline";
      value.protocol = "WireGuard";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-13";
      value.source = "mesh-gateway";
      value.target = "research-node";
      value.latency = 28;
      value.bandwidth = 500;
      value.status = "online";
      value.protocol = "WireGuard";
      data.connections.push_back(std::move(value)); }
    { Connection value;
      value.id = "link-14";
      value.source = "research-node";
      value.target = "ws-eva";
      value.latency = 0;
      value.bandwidth = 0;
      value.status = "offline";
      value.protocol = "WireGuard";
      data.connections.push_back(std::move(value)); }
    { Notification value;
      value.id = "n-build";
      value.title = "Сборочный сервер: высокая нагрузка";
      value.text = "Загрузка CPU достигла 87%. Проверьте очередь сборок.";
      value.severity = "warning";
      value.time = "2 мин назад";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.resourceId = "dev-build";
      data.notifications.push_back(std::move(value)); }
    { Notification value;
      value.id = "n-stage";
      value.title = "Тестовое окружение недоступно";
      value.text = "Последнее наблюдение 18 минут назад.";
      value.severity = "warning";
      value.time = "18 мин назад";
      value.organizationId = "orion";
      value.departmentId = "operations";
      value.resourceId = "vm-stage";
      data.notifications.push_back(std::move(value)); }
    { Notification value;
      value.id = "n-help";
      value.title = "Запрос на рабочее окружение";
      value.text = "Анна запросила доступ к новой среде разработки.";
      value.severity = "info";
      value.time = "25 мин назад";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.ownerId = "anna";
      data.notifications.push_back(std::move(value)); }
    { Notification value;
      value.id = "n-backup";
      value.title = "Демонстрационная проверка завершена";
      value.text = "Синтетический отчёт инфраструктуры доступен.";
      value.severity = "success";
      value.time = "34 мин назад";
      value.organizationId = "orion";
      value.departmentId = "operations";
      value.ownerId = "alex";
      data.notifications.push_back(std::move(value)); }
    { Notification value;
      value.id = "n-own";
      value.title = "Ваше рабочее пространство готово";
      value.text = "Основная станция и среда разработки доступны в деморежиме.";
      value.severity = "success";
      value.time = "42 мин назад";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.ownerId = "anna";
      data.notifications.push_back(std::move(value)); }
    { Notification value;
      value.id = "n-research";
      value.title = "Узел лаборатории доступен";
      value.text = "Синтетическая проверка соединения пройдена.";
      value.severity = "info";
      value.time = "1 ч назад";
      value.organizationId = "northstar";
      value.departmentId = "research";
      value.ownerId = "mark";
      data.notifications.push_back(std::move(value)); }
    { Report value;
      value.id = "rep-org";
      value.title = "Доступность рабочих мест";
      value.organizationId = "orion";
      value.period = "Последние 7 дней";
      value.value = "99,8%";
      value.trend = "+0,2%";
      value.description = "Синтетическая доступность инфраструктуры. Не показатель производительности сотрудников.";
      data.reports.push_back(std::move(value)); }
    { Report value;
      value.id = "rep-eng";
      value.title = "Состояние команды разработки";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.period = "Эта неделя";
      value.value = "3 из 4";
      value.trend = "На связи";
      value.description = "Добровольно выставленные рабочие статусы участников команды.";
      data.reports.push_back(std::move(value)); }
    { Report value;
      value.id = "rep-own";
      value.title = "Мои рабочие сеансы";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.ownerId = "anna";
      value.period = "Эта неделя";
      value.value = "4 сеанса";
      value.trend = "Демо";
      value.description = "Только собственные соединения. Содержание экрана и нажатия клавиш не собираются.";
      data.reports.push_back(std::move(value)); }
    { Report value;
      value.id = "rep-research";
      value.title = "Доступность исследовательских узлов";
      value.organizationId = "northstar";
      value.departmentId = "research";
      value.period = "Последние 7 дней";
      value.value = "98,6%";
      value.trend = "+0,4%";
      value.description = "Синтетическая сводка лаборатории.";
      data.reports.push_back(std::move(value)); }
    { Policy value;
      value.id = "policy-consent";
      value.key = "requireConsent";
      value.label = "Подтверждение удалённого доступа";
      value.description = "Владелец устройства подтверждает каждое новое интерактивное подключение.";
      value.value = "true"; value.valueType = "boolean";
      value.scope = "global";
      value.source = "Глобальная политика безопасности";
      value.inherited = true;
      value.editable = false;
      value.version = 1;
      data.policies.push_back(std::move(value)); }
    { Policy value;
      value.id = "policy-stop";
      value.key = "localStop";
      value.label = "Локальное завершение сеанса";
      value.description = "У владельца всегда остаётся доступная кнопка завершения всех интерактивных сеансов.";
      value.value = "true"; value.valueType = "boolean";
      value.scope = "global";
      value.source = "Обязательное правило экосистемы";
      value.inherited = true;
      value.editable = false;
      value.version = 1;
      data.policies.push_back(std::move(value)); }
    { Policy value;
      value.id = "policy-orion-timeout";
      value.key = "sessionTimeout";
      value.label = "Ожидание согласия, минут";
      value.description = "Время действия запроса на подключение.";
      value.value = "5"; value.valueType = "number";
      value.scope = "organization";
      value.organizationId = "orion";
      value.source = "Orion Systems";
      value.inherited = false;
      value.editable = true;
      value.version = 1;
      data.policies.push_back(std::move(value)); }
    { Policy value;
      value.id = "policy-orion-notifications";
      value.key = "maintenanceNotifications";
      value.label = "Уведомления об обслуживании";
      value.description = "Показывать участникам компании запланированные работы.";
      value.value = "true"; value.valueType = "boolean";
      value.scope = "organization";
      value.organizationId = "orion";
      value.source = "Orion Systems";
      value.inherited = false;
      value.editable = true;
      value.version = 1;
      data.policies.push_back(std::move(value)); }
    { Policy value;
      value.id = "policy-eng-help";
      value.key = "teamRequests";
      value.label = "Заявки в пределах команды";
      value.description = "Тимлидер может согласовывать рабочие запросы своего отдела.";
      value.value = "true"; value.valueType = "boolean";
      value.scope = "department";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.source = "Разработка · Orion Systems";
      value.inherited = false;
      value.editable = true;
      value.version = 1;
      data.policies.push_back(std::move(value)); }
    { Policy value;
      value.id = "policy-research";
      value.key = "sessionTimeout";
      value.label = "Ожидание согласия, минут";
      value.description = "Время действия запроса лаборатории.";
      value.value = "5"; value.valueType = "number";
      value.scope = "organization";
      value.organizationId = "northstar";
      value.source = "Northstar Lab";
      value.inherited = false;
      value.editable = true;
      value.version = 1;
      data.policies.push_back(std::move(value)); }
    { Integration value;
      value.id = "windows";
      value.name = "Windows";
      value.description = "Рабочие станции и удалённый экран";
      value.status = "demo";
      value.capability = "desktop";
      value.version = "Контракт адаптера v1";
      data.integrations.push_back(std::move(value)); }
    { Integration value;
      value.id = "linux";
      value.name = "Linux";
      value.description = "Терминал, файлы и системные службы";
      value.status = "demo";
      value.capability = "terminal";
      value.version = "Контракт адаптера v1";
      data.integrations.push_back(std::move(value)); }
    { Integration value;
      value.id = "android";
      value.name = "Android";
      value.description = "Мобильные рабочие устройства";
      value.status = "demo";
      value.capability = "desktop";
      value.version = "Контракт адаптера v1";
      data.integrations.push_back(std::move(value)); }
    { Integration value;
      value.id = "proxmox";
      value.name = "Proxmox";
      value.description = "Физические узлы и виртуальные машины";
      value.status = "not-connected";
      value.capability = "resources";
      value.version = "Адаптер не подключён";
      data.integrations.push_back(std::move(value)); }
    { Integration value;
      value.id = "qemu";
      value.name = "QEMU / KVM";
      value.description = "Виртуальные рабочие среды";
      value.status = "not-connected";
      value.capability = "desktop";
      value.version = "Адаптер не подключён";
      data.integrations.push_back(std::move(value)); }
    { Integration value;
      value.id = "lxc";
      value.name = "LXC";
      value.description = "Изолированные системные контейнеры";
      value.status = "not-connected";
      value.capability = "terminal";
      value.version = "Адаптер не подключён";
      data.integrations.push_back(std::move(value)); }
    { Integration value;
      value.id = "ipmi";
      value.name = "IPMI";
      value.description = "Управление аппаратной инфраструктурой";
      value.status = "not-connected";
      value.capability = "desktop";
      value.version = "Адаптер не подключён";
      data.integrations.push_back(std::move(value)); }
    { Integration value;
      value.id = "emergmesh";
      value.name = "EmergMesh";
      value.description = "Сеть, рабочие пространства и сеансы";
      value.status = "demo";
      value.capability = "network";
      value.version = "Демонстрационный транспорт v1";
      data.integrations.push_back(std::move(value)); }
    { Request value;
      value.id = "req-1";
      value.title = "Среда для нового проекта";
      value.description = "Нужна дополнительная виртуальная машина для проверки интерфейса.";
      value.ownerId = "anna";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "open";
      value.priority = "Обычный";
      value.createdAt = "Сегодня, 14:25";
      value.version = 1;
      data.requests.push_back(std::move(value)); }
    { Request value;
      value.id = "req-2";
      value.title = "Увеличение памяти сборочного сервера";
      value.description = "Проверить нагрузку и запланировать ресурсы.";
      value.ownerId = "daniel";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "in-progress";
      value.priority = "Высокий";
      value.createdAt = "Сегодня, 12:40";
      value.version = 1;
      data.requests.push_back(std::move(value)); }
    { Request value;
      value.id = "req-3";
      value.title = "Доступ к архиву материалов";
      value.description = "Добавить рабочую папку проекта.";
      value.ownerId = "irina";
      value.organizationId = "orion";
      value.departmentId = "design";
      value.status = "open";
      value.priority = "Обычный";
      value.createdAt = "Сегодня, 11:10";
      value.version = 1;
      data.requests.push_back(std::move(value)); }
    { Request value;
      value.id = "req-4";
      value.title = "Проверка сетевого подключения";
      value.description = "Синтетическая заявка лаборатории.";
      value.ownerId = "eva";
      value.organizationId = "northstar";
      value.departmentId = "research";
      value.status = "open";
      value.priority = "Обычный";
      value.createdAt = "Вчера";
      value.version = 1;
      data.requests.push_back(std::move(value)); }
    { Task value;
      value.id = "task-1";
      value.title = "Проверить компоненты навигации";
      value.ownerId = "anna";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "in-progress";
      value.priority = "Обычный";
      value.due = "Сегодня, 18:00";
      value.version = 1;
      data.tasks.push_back(std::move(value)); }
    { Task value;
      value.id = "task-2";
      value.title = "Подготовить окружение для релиза";
      value.ownerId = "daniel";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "todo";
      value.priority = "Высокий";
      value.due = "Завтра, 12:00";
      value.version = 1;
      data.tasks.push_back(std::move(value)); }
    { Task value;
      value.id = "task-3";
      value.title = "Проверить серверные разрешения";
      value.ownerId = "max";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "done";
      value.priority = "Высокий";
      value.due = "Сегодня";
      value.version = 1;
      data.tasks.push_back(std::move(value)); }
    { Task value;
      value.id = "task-4";
      value.title = "Обновить документацию интерфейса";
      value.ownerId = "anna";
      value.organizationId = "orion";
      value.departmentId = "engineering";
      value.status = "todo";
      value.priority = "Обычный";
      value.due = "Завтра";
      value.version = 1;
      data.tasks.push_back(std::move(value)); }
    { Task value;
      value.id = "task-5";
      value.title = "Проверить резервное копирование";
      value.ownerId = "oleg";
      value.organizationId = "orion";
      value.departmentId = "operations";
      value.status = "todo";
      value.priority = "Обычный";
      value.due = "Сегодня, 20:00";
      value.version = 1;
      data.tasks.push_back(std::move(value)); }
    { Task value;
      value.id = "task-6";
      value.title = "Подготовить графику релиза";
      value.ownerId = "irina";
      value.organizationId = "orion";
      value.departmentId = "design";
      value.status = "in-progress";
      value.priority = "Обычный";
      value.due = "Завтра";
      value.version = 1;
      data.tasks.push_back(std::move(value)); }
    { Task value;
      value.id = "task-7";
      value.title = "Проверить исследовательский стенд";
      value.ownerId = "eva";
      value.organizationId = "northstar";
      value.departmentId = "research";
      value.status = "todo";
      value.priority = "Обычный";
      value.due = "Понедельник";
      value.version = 1;
      data.tasks.push_back(std::move(value)); }
    { Principal principal;
      const auto found = std::find_if(data.people.begin(), data.people.end(), [](const Person& person) { return person.id == "alex"; });
      static_cast<Person&>(principal) = *found; principal.scopeLabel = "Все организации";
      { Scope scope; scope.kind = ScopeKind::Global;
        principal.grants.push_back(Grant{"*", std::move(scope)}); }
      model.principals.emplace(Role::Admin, std::move(principal)); }
    { Principal principal;
      const auto found = std::find_if(data.people.begin(), data.people.end(), [](const Person& person) { return person.id == "maria"; });
      static_cast<Person&>(principal) = *found; principal.scopeLabel = "Orion Systems · вся компания";
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"device.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"network.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"network.diagnose", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"terminal.run", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"files.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"session.connect", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"session.stop", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"sessions.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"tasks.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"tasks.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"requests.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"requests.create", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"reports.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "maria";
        principal.grants.push_back(Grant{"notifications.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"device.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"network.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"people.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"tasks.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"requests.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"reports.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"notifications.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"sessions.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"requests.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"tasks.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"people.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Organization;
        scope.organizationId = "orion";
        principal.grants.push_back(Grant{"policy.update", std::move(scope)}); }
      model.principals.emplace(Role::Manager, std::move(principal)); }
    { Principal principal;
      const auto found = std::find_if(data.people.begin(), data.people.end(), [](const Person& person) { return person.id == "daniel"; });
      static_cast<Person&>(principal) = *found; principal.scopeLabel = "Orion Systems · Разработка";
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"device.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"network.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"network.diagnose", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"terminal.run", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"files.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"session.connect", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"session.stop", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"sessions.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"tasks.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"tasks.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"requests.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"requests.create", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"reports.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "daniel";
        principal.grants.push_back(Grant{"notifications.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"device.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"network.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"people.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"tasks.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"requests.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"reports.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"notifications.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"sessions.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"requests.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"tasks.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"policy.update", std::move(scope)}); }
      model.principals.emplace(Role::Lead, std::move(principal)); }
    { Principal principal;
      const auto found = std::find_if(data.people.begin(), data.people.end(), [](const Person& person) { return person.id == "anna"; });
      static_cast<Person&>(principal) = *found; principal.scopeLabel = "Мои рабочие места";
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"device.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"network.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"network.diagnose", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"terminal.run", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"files.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"session.connect", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"session.stop", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"sessions.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"tasks.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"tasks.manage", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"requests.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"requests.create", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"reports.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Owner;
        scope.ownerId = "anna";
        principal.grants.push_back(Grant{"notifications.read", std::move(scope)}); }
      { Scope scope; scope.kind = ScopeKind::Department;
        scope.organizationId = "orion";
        scope.departmentId = "engineering";
        principal.grants.push_back(Grant{"people.read", std::move(scope)}); }
      model.principals.emplace(Role::Employee, std::move(principal)); }
    for (const auto& device : data.devices) model.generations[device.id] = 0;
    return model;
}
} // namespace emergmesh::detail

namespace emergmesh {
namespace {
std::string value(const Command& command, const std::string& key, const std::string& fallback = {}) {
    const auto item = command.input.find(key); return item == command.input.end() ? fallback : item->second;
}
std::string trim(std::string input) {
    const auto start = input.find_first_not_of(" \t\r\n");
    if (start == std::string::npos) return {};
    return input.substr(start, input.find_last_not_of(" \t\r\n") - start + 1);
}
Result readDemo(const Principal& principal, const Device& device, const Command& command, std::int64_t now) {
    Result result; result.ok = true; result.resourceId = device.id;
    const auto refuse = [&]() { Result failure; failure.error = "invalid_request"; failure.message = "Параметры отсутствуют в демонстрационном списке. Реальные действия не выполнялись."; return failure; };
    if (command.action == "terminal.run") {
        const auto text = trim(value(command, "command"));
        const std::map<std::string, std::string> lines = {
            {"help", "Демонстрационный терминал\nКоманды: help, ls, ls -la, pwd, uname, uname -a, whoami, date, clear.\nКоманды не исполняются на реальном устройстве."},
            {"ls", "Проекты/  Документы/  О рабочем пространстве.txt  Заметки проекта.md"},
            {"ls -la", "drwxr-xr-x  Проекты/\ndrwxr-xr-x  Документы/\n-rw-r--r--  О рабочем пространстве.txt\n-rw-r--r--  Заметки проекта.md"},
            {"pwd", "/workspace"}, {"uname", device.platform}, {"uname -a", device.platform + " · synthetic kernel · EmergMesh demo"},
            {"whoami", principal.name}, {"date", "Время демонстрационной среды: " + std::to_string(now) + " мс UTC (Unix)"}, {"clear", ""}
        };
        const auto output = lines.find(text); if (output == lines.end()) return refuse();
        result.output = output->second; result.clear = text == "clear"; result.message = "Результат разрешённой демонстрационной команды.";
    } else if (command.action == "files.list") {
        const auto path = value(command, "path", "/workspace");
        if (path == "/workspace" || path == "/") result.files = {
            {"projects", "Проекты", "/workspace/Проекты", "folder", "—", "Сегодня, 14:40"},
            {"documents", "Документы", "/workspace/Документы", "folder", "—", "Сегодня, 12:15"},
            {"readme", "О рабочем пространстве.txt", "/workspace/О рабочем пространстве.txt", "file", "1,2 КБ", "Сегодня, 09:00"},
            {"notes", "Заметки проекта.md", "/workspace/Заметки проекта.md", "file", "2,4 КБ", "Вчера, 17:25"}
        };
        else if (path == "/workspace/Проекты") result.files = {{"companion", "EmergMesh Companion", "/workspace/Проекты/EmergMesh Companion", "folder", "—", "Сегодня"}};
        else if (path == "/workspace/Документы") result.files = {{"guide", "Начало работы.txt", "/workspace/Документы/Начало работы.txt", "file", "0,8 КБ", "Вчера"}};
        else if (path == "/workspace/Проекты/EmergMesh Companion") result.files = {{"project-guide", "README.md", "/workspace/Проекты/EmergMesh Companion/README.md", "file", "0,6 КБ", "Сегодня"}};
        else return refuse();
        result.output = path; result.message = "Синтетический каталог загружен.";
    } else if (command.action == "files.open") {
        const std::map<std::string, std::string> contents = {
            {"/workspace/О рабочем пространстве.txt", "EmergMesh Companion\n\nЭто синтетическое рабочее пространство. Файлы, устройства и соединения демонстрационные. Реальные файлы не читаются.\n\nПрава доступа проверяются сервисом до выдачи содержимого."},
            {"/workspace/Заметки проекта.md", "# Проект Companion\n\n- Пять основных разделов\n- Общая тема Exoboot\n- Раздельные разрешения и возможности устройств\n- Явное согласие на интерактивный сеанс\n"},
            {"/workspace/Документы/Начало работы.txt", "Выберите рабочую станцию и запросите демонстрационное подключение. Подтвердите моделирование согласия владельца. Завершите сеанс красной кнопкой."},
            {"/workspace/Проекты/EmergMesh Companion/README.md", "# EmergMesh Companion\n\nЭто демонстрационный проект интерфейса.\n\nНастоящие исходники и отчёт приёмки находятся в поставляемом проекте. Содержимое этого файлового менеджера синтетическое."}
        };
        const auto found = contents.find(value(command, "path")); if (found == contents.end()) return refuse();
        result.output = found->second; result.message = "Открыт синтетический файл.";
    } else if (command.action == "network.diagnose") {
        const auto kind = value(command, "kind", "ping");
        if (kind != "ping" && kind != "route" && kind != "dns" && kind != "latency") return refuse();
        result.output = "Синтетическая проверка: " + device.name + "\n4/4 демонстрационных ответа · " + std::to_string(device.latency) + " мс\nСетевые пакеты не отправлялись.";
        result.message = "Демонстрационная диагностика завершена.";
    } else return refuse();
    return result;
}
class DemoTransport final : public ITransport {
public:
    explicit DemoTransport(Clock clock) : model_(detail::demoModel()), clock_(clock ? std::move(clock) : Clock(detail::systemMilliseconds)) {}
    Snapshot snapshot(Role role) override { std::lock_guard guard(mutex_); return detail::project(model_, role, clock_()); }
    Result execute(Role role, const Command& command) override { std::lock_guard guard(mutex_); return detail::dispatch(model_, role, command, clock_(), readDemo); }
    bool can(Role role, std::string_view action, std::string_view target) const override { std::lock_guard guard(mutex_); return detail::modelCan(model_, role, action, target, clock_()); }
private:
    mutable std::mutex mutex_;
    mutable detail::Model model_; // Clock-driven expiry is maintained under mutex even in can().
    Clock clock_;
};
} // namespace
std::unique_ptr<ITransport> makeDemoTransport(Clock clock) { return std::make_unique<DemoTransport>(std::move(clock)); }
} // namespace emergmesh
