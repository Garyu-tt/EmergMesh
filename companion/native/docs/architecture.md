# Архитектура native Companion

## Модули

| Модуль | Файлы / target | Граница |
| --- | --- | --- |
| Companion UI | `src/app.cpp`, EmergMeshCompanion | Win32 окно, нативные контролы, Direct2D/DirectWrite, представление состояния |
| Core | `core.hpp`, `src/core.cpp`, em_core | UTF-8 модели, scoped permissions, capability, версии, согласие, проекция, idempotency |
| Transport | `ITransport`, `src/transport.cpp` | Доставка команд / snapshots; Live сейчас закрыт и отключён |
| Demo | `src/demo.cpp`, em_demo | Изолированные синтетические fixtures и действия 0.3.0 |
| Agent | `platform.hpp`, `src/platform/win32_agent.cpp`, em_platform | Непривилегированная локальная интеграция текущего Windows-пользователя |
| Shared UI | `shared_ui.hpp`, `src/shared_ui.cpp`, em_shared | Общие токены, layout, focus, оригинальный vector painter и Exoboot C registry |
| Zephyr | `Application::zephyrPanel`, native child window | Представление единственных общих settings/sessions; без своего транспорта |

Core, Demo и renderer-neutral Shared UI не зависят от Windows. Это основа будущего Linux host. `Agent` здесь не устанавливает фоновый административный сервис: его контракт ограничен настройками, треем, Credential Manager, уведомлениями, звуком и оконной геометрией.

## Источник полномочий

Каждый grant связывает конкретное permission с конкретным scope. Авторизация команды повторяется в Core до чтения idempotency receipt. Capabilities устройства проверяются отдельно. Проекция формируется до счётчиков и топологии; скрытые endpoints не попадают в связи. Контекстный фильтр интерфейса может сузить уже разрешённую проекцию, но не расширить её.

`Role` в Demo выбирает фиксированную синтетическую личность. В Live переключатель роли недоступен. Будущий транспорт должен преобразовывать подписанный/аутентифицированный ответ доверенного сервиса в Principal, не принимать роль или scopes от UI как доказательство полномочий.

## Сеансы и версии

Команды содержат request ID, ожидаемый instance ID и, для версионных ресурсов, expectedVersion. Session consent связан с generation endpoint. Stop увеличивает generation и закрывает все сеансы endpoint; исчерпание счётчиков запрещает новое соединение, но не запрещает аварийную остановку.

Оболочка имеет локальный запрет на отображение остановленных сеансов. Он устанавливается до команды transport и действует из любого раздела. Новый сеанс требует нового request и явного согласия. Переход в другой режим закрывает доступные активные демосеансы.

Текущий Demo transport синхронный и исполняет только короткие bounded операции памяти. Реальный сетевой transport должен быть подключён через cancellable worker и marshaling готового snapshot в UI-thread; сетевые ожидания в оконной процедуре недопустимы. API Core и платформенные функции разделены, поэтому сетевой worker не получает HWND и прямые административные функции.

## Долговечность и секреты

Settings сохраняются атомарно в профиль текущего пользователя. Demo domain state живёт только в текущем процессе. Секреты хранятся в Windows Credential Manager с пространством имён приложения и профиля; в settings присутствует только HTTPS endpoint без userinfo, query и fragment.

Автозапуск — отдельное явное действие HKCU Run. Загрузка/сохранение settings его не включает. Установщик не включает автозапуск. Удаление приложения не удаляет пользовательские рабочие файлы, настройки и credentials молча.

## Переиспользование в Mikoshi

`em_shared` не импортирует Core EmergMesh и не регистрирует Switch hardware catalog. Векторная геометрия, цвета, layout и focus независимы от домена. Exoboot C ABI registry получает отдельный контекст `emergmesh`; будущий Mikoshi может регистрировать собственный набор routes в том же механизме. Новый layout и platform-Agent размещены отдельно от приложения, чтобы извлечение общей библиотеки не требовало переписывать domain views.

Веб-прототип 0.3.0 сохранён без изменений: commit `12a0c6f9e71be60681993207156d1d2147ea18f2`, приватный Site `appgprj_6b256850bf84819181cbcd6b63ebc96c`.
