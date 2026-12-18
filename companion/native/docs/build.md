# Сборка и проверка EmergMesh Companion 0.6.0

Команды ниже выполняются из `companion/native`. Одобренный вид 0.5.0 сохраняется;
сборка и тесты не подменяют визуальную приёмку нового выпуска.

## Зависимости и provenance

| Компонент | Источник версии |
| --- | --- |
| EmergMesh Companion | `CMakeLists.txt`, версия 0.6.0 |
| ExoUI 0.2 | Полный commit и хеш дерева в `EXOUI.lock.json` |
| LLVM-MinGW UCRT | 20261117, URL/SHA-256 в `DEPENDENCIES.lock.json` |
| CMake для release cross-build | 3.31.12, lock |
| Ninja для release cross-build | 1.13.2, lock |
| Python для упаковки | 3.11 или новее |
| Node для изолированного R05 harness | 22.16.0 |
| Upstream R05 | Commit и SHA-256 файлов в `labs/r05-upstream.lock.json` |

В Git checkout получите закреплённый submodule `dependencies/exoui` с доступом
к его репозиторию. Альтернатива — полный checkout через
`-DEXOUI_SOURCE_DIR=/absolute/exoui`. Source ZIP уже содержит полную ExoUI и
собирается без приватного clone. Только отдельным R05 lab тестам нужен внешний
gateway checkout закреплённой ревизии.

`EXOUI.lock.json` проверяется по полному дереву даже без `.git`. Переопределение
`EM_EXOUI_SOURCE` не может незаметно отличаться от дерева, использованного CMake.
`dependencies/ExoUI-SOURCE.json` в Source ZIP хранит хеш каждого файла; Git HEAD
изменённого worktree сам по себе не считается исходным pin.

## Windows: MSVC и Ninja

Откройте x64 Developer Shell с C++20 compiler, Windows SDK, CMake 3.25+ и Ninja:

```powershell
cmake -S . -B build/windows -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON -DEXOUI_BUILD_TESTS=ON -DEXOUI_BUILD_EXAMPLES=ON -DEXOUI_WARNINGS_AS_ERRORS=ON
cmake --build build/windows --parallel 2
ctest --test-dir build/windows --output-on-failure
python scripts/package.py build/windows dist
```

Для Visual Studio multi-config generator:

```powershell
cmake -S . -B build/msvc -A x64 -DBUILD_TESTING=ON -DEXOUI_BUILD_TESTS=ON -DEXOUI_BUILD_EXAMPLES=ON -DEXOUI_WARNINGS_AS_ERRORS=ON
cmake --build build/msvc --config Release --parallel 2
ctest --test-dir build/msvc -C Release --output-on-failure
python scripts/package.py build/msvc/Release dist
```

Упаковщик разрешает известные пути ExoUI `build/exoui` и
`build/exoui/Release`. Конфликтующие копии одного EXE отклоняются. Используйте
чистый build при смене toolchain. Не смешивайте результаты разных конфигураций.

## Linux: portable части и cross-build Windows

```sh
cmake -S . -B build/linux -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON -DEXOUI_BUILD_TESTS=ON -DEXOUI_BUILD_EXAMPLES=ON -DEXOUI_WARNINGS_AS_ERRORS=ON
cmake --build build/linux --parallel 2
ctest --test-dir build/linux --output-on-failure
```

Эти тесты проверяют переносимые Core, R05 projection, topology adapter и ExoUI.
Они не запускают графический Linux host или Windows WinHTTP/Credential Manager.

```sh
EM_DEPS=/absolute/pinned-dependencies sh scripts/build_server.sh
# При внешнем checkout также задайте EM_EXOUI_SOURCE=/absolute/exoui.
```

Скрипт проверяет закреплённые инструменты, включает все native tests/examples,
собирает Windows x64 приложение и installer со статическим runtime, PE security
flags и фиксированной меткой времени, затем упаковывает `dist`. Это подготовка
Windows binaries; аппаратный запуск и визуальная проверка выполняются на Windows.

## Что проверяет упаковщик

`python scripts/package.py BUILD OUTPUT` требует основной EXE, Setup, все 13
тестовых EXE и `exoui_graph_benchmark.exe`. Он проверяет native PE x64 и runtime
imports, полное дерево ExoUI, лицензии, точное соответствие installer RCDATA
текущему payload и notices. Неполная библиотека без motion/feedback/graph
отклоняется. Результаты сначала собираются во временном staging-каталоге.

| Результат | Содержимое |
| --- | --- |
| `EmergMeshCompanion.exe` | Самостоятельный EXE; обычный пользовательский профиль |
| `EmergMesh-Companion-0.6.0-Windows-x64-Portable.zip` | EXE, `portable.mode`, notices и инструкция |
| `EmergMesh-Companion-0.6.0-Setup-x64.exe` | Установщик текущего пользователя |
| `EmergMesh-Companion-0.6.0-Windows-x64-Tests.zip` | Native tests, CPU graph benchmark и lab runners |
| `EmergMesh-Companion-0.6.0-Source.zip` | Полный native source, ExoUI, notices, build/test scripts и Companion CI workflows |
| `SHA256SUMS.txt`, `build-artifacts.json` | Хеши артефактов, зависимостей, тестов и embedded resources |

Полнота исходников означает возможность нативной сборки. R05 harness намеренно
проверяет отдельно полученный реальный upstream; его серверная реализация не
копируется в UI. Optional GPL Exoboot external-consumer fixture также запускается
из отдельного закреплённого checkout, а не распространяется скрытым бинарником.

## Тесты и реальное окно

CTest запускает переносимые тесты и доступные платформенные fixtures.
`EmergMeshLiveHttpTests.exe` требует отдельный изолированный HTTP harness и не
является самостоятельным smoke-test. Полный состав и команды приведены в
[windows-test-bundle.md](../tests/windows-test-bundle.md).

```powershell
./tests/run_native_ui.ps1 -ApplicationPath C:/release/EmergMeshCompanion.exe -ReportPath C:/qa/new-ui-results.json
./tests/installer_smoke.ps1 -SetupPath C:/release/EmergMesh-Companion-0.6.0-Setup-x64.exe -ApplicationPath C:/release/EmergMeshCompanion.exe -ReportPath C:/qa/new-installer-results.json
./tests/run_live_gateway.ps1 -NodePath C:/tools/node-v22.16.0/node.exe -UpstreamPath C:/qa/r05-upstream -NativeDecoderPath C:/release/EmergMeshLiveTests.exe -NativeHttpPath C:/release/EmergMeshLiveHttpTests.exe -ReportPath C:/qa/new-r05-results.json
```

Изолированное визуальное испытание Live:

```powershell
& C:/tools/node-v22.16.0/node.exe ./tests/r05_visual_integration.mjs C:/qa/r05-upstream C:/release/EmergMeshCompanion.exe C:/qa/new-live-captures C:/qa/new-live-report.json
```

Harness использует Node 22.16.0, новый временный profile/SQLite, literal-loopback
listener, одноразовый секрет и синхронный audit. Данные лабораторные, явно
синтетические; проверяется реальный upstream и WinHTTP, а не production infra.
`--live-lab-endpoint` разрешён только в специальном visual-QA сценарии с новым
абсолютным `--profile`, `--visual-capture` и `EM_R05_TEST_TOKEN` дочернего процесса.
Обычное Live-подключение по-прежнему требует явного согласия пользователя.

Для Demo hardware screenshots:

```powershell
./EmergMeshCompanion.exe --profile C:/qa/new-demo-profile --visual-capture C:/qa/new-demo-captures
./EmergMeshCompanion.exe --profile C:/qa/new-benchmark-profile --benchmark C:/qa/new-ready.json
```

Сравнивайте новые hardware-кадры с 0.5 baseline и сохранённым 0.3 прототипом при
сопоставимой клиентской области. Проверяйте все разделы, обе темы, fullscreen и
100/125/150/175/200% DPI. `--benchmark` оставляет процесс открытым после readiness;
startup metric исключает Windows loader. CPU `exoui_graph_benchmark` измеряет
построение scene, не GPU frame time или физическую задержку ввода. Сохраняйте
host/compiler, полное распределение и выбросы. WARP разрешается только явно
для функционального CI, не визуальной приёмки.

## CI и ограничения доступа

`companion-native.yml` получает приватную ExoUI по gitlink через read-only
`EXOUI_READ_TOKEN`. Если секрета нет, требуется штатное действие владельца
репозитория; workflow не подменяет зависимость. `companion-r05.yml` независимо
проверяет gateway/decoder/WinHTTP без графической зависимости. Успех отдельного
workflow не означает, что весь native CI разблокирован или что визуальная
приёмка закончена.
