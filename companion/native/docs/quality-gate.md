# UX Quality Gate: кандидат и stable

Требование владельца закреплено в [EmergMesh #1584](https://github.com/Garyu-tt/EmergMesh/issues/1584): каждый выпускаемый компонент должен пройти Functional, Visual, Interaction, Performance и Security. Успешная сборка, синтетические данные или наличие PNG не заменяют эти проверки. Companion 0.5.0 остаётся утверждённым визуальным эталоном; этот gate не создаёт новый интерфейс.

## Что делает упаковщик

Существующий `scripts/package.py BUILD OUTPUT` продолжает работать и сохраняет имена пяти основных артефактов. Его результат теперь явно **candidate**. Без manifest все категории получают `NOT_RUN`, `stable_eligible=false`, а known issues остаются `null`: неизвестное состояние не выдаётся за отсутствие дефектов.

Упаковщик помещает `release-quality.json` рядом с EXE, в Portable/Tests ZIP и в корень Source ZIP. `build-artifacts.json` содержит то же решение и hash/размер отдельного quality record. `SHA256SUMS.txt` включает quality record. Бинарник не меняется ради этой маркировки; standalone EXE должен распространяться вместе с metadata. Внешнее переименование файла или публикация в обход упаковщика этой локальной проверкой не контролируются.

Для проверенного, но ещё не принятого кандидата:

```sh
python scripts/package.py build/windows dist/candidate \
  --quality-gate /absolute/reviewed-gate.json \
  --evidence-root /absolute/evidence-root
```

Статусы `FAIL`, `BLOCKED`, `NOT_RUN` допустимы только как честно записанное состояние кандидата. Если переданный manifest имеет некорректную структуру, испорченные evidence, устаревший EXE или ExoUI pin, упаковка останавливается даже для candidate.

Для stable необходим явный режим:

```sh
python scripts/package.py build/windows dist/stable \
  --release-mode stable \
  --quality-gate /absolute/reviewed-gate.json \
  --evidence-root /absolute/evidence-root
```

Все обязательные checkpoints, независимое review, запись действующего одобрения визуального эталона и все записи known issues должны иметь `PASS` с требуемыми evidence. Также требуется `source_binding=PASS`: точное содержимое включаемых исходников должно совпадать с описью сборки. Значения по умолчанию, исключения `xfail`, override для stable или флаг «игнорировать известные дефекты» отсутствуют. Отказ происходит до изменения выходных файлов. После проверки bytes EXE фиксируются и используются одинаково в standalone и Portable; подмена EXE между проверкой и фиксацией отклоняется. Bytes установщика также фиксируются: его hash/размер и hash/размер приложения должны совпасть с результатом существующей проверки embedded payload. Поздняя подмена setup не может приложить к прошедшему gate EXE другой installer.

CI существующего native workflow явно упаковывает кандидаты. Независимый Python job проверяет validator и упаковку без приватного checkout ExoUI. Он не отменяет блокировку native jobs при отсутствующем `EXOUI_READ_TOKEN` и не выдаёт их за успешно выполненные.

## Формат manifest v1

Полный реальный пример — [companion-0.6.0-r5.json](../release-gates/companion-0.6.0-r5.json). Верхний уровень содержит только `schema`, `candidate_id`, `version`, `candidate`, `authors`, `evidence`, `build_evidence`, `source_evidence`, `categories`, `known_issues`, `review`, `owner_ux_acceptance`. Unknown fields и повторные JSON keys отвергаются, чтобы опечатка не становилась обходом проверки. JSON ограничен 64 вложенными контейнерами и 128 десятичными цифрами в целочисленном литерале (без знака); пределы одинаковы для manifest, receipts и lock.

`candidate` связывает полный application commit, SHA-256 фактического EXE и три поля ExoUI: commit, source-tree SHA-256 и `lock_sha256`. Последний вычисляется от компактного UTF-8 JSON полного parsed lock с сортированными ключами (`ensure_ascii=True`). Он устойчив к CRLF/пробелам/порядку ключей файла, но меняется при изменении его содержания. Привязка actual source tree к lock продолжает проверяться существующей `dependency()` упаковщика.

`build_evidence` указывает на проверенный JSON build receipt. Требуются `completed=true`, совпадающие `source.application_commit`, `source.exoui_commit`, `source.exoui_source_tree_sha256` и `binaries.EmergMeshCompanion.exe.{bytes,sha256}`. Это формат существующего R5 build receipt. Manifest и структурированные receipts разбираются из тех же ограниченных снимков байтов, чьи hashes сохраняются или проверяются; повторное чтение изменённого receipt не может заменить проверенное содержимое. При повторном чтении build receipt и source inventory также сверяется идентичность с первоначально проверенным файлом; замена даже идентичными bytes вызывает отказ.

`source_evidence` указывает на `source_inventory` — существующий stage manifest schema 2 с полями `application_commit`, `exoui_commit`, `exoui_source_tree_sha256`, `source_tree_sha256`, `files`. Каждый file record содержит точные `bytes` и `sha256`; map хешируется как compact sorted JSON. Его hash обязан совпасть и с inventory, и с `build_evidence.source.source_tree_sha256`. ExoUI subset отдельно совпадает с source-tree hash в lock. Дополнительные поля существующего receipt, например Git tree и pinned R05 commit, сохраняются без переименования.

Упаковщик однократно читает включаемые source bytes и переводит пути архива в существующие roots `repository/` и `exoui/`. Полный map должен совпасть с соответствующей частью build inventory: изменение, удаление и добавление файла требуют новой сборки и новой описи. Проверенные bytes затем попадают в Source ZIP и в копии документов/скриптов Portable и Tests. Generated `ExoUI-SOURCE.json` и итоговый `release-quality.json` — metadata упаковки, поэтому не являются входами сборки. Раздел `r05-upstream/` остаётся внешним pinned checkout для lab harness; Source ZIP не заявляет включение этого сервиса. Сравнение работает для dirty checkout и архива без `.git`, а не только для совпадающего HEAD.

Gate assessment создаётся после сборки и хранится вне включаемого source tree, чтобы не создавать циклический hash собственного manifest. Замороженные assessments прежних сборок можно сохранять в `release-gates/` как документацию. Изменение инструментов или документации также изменяет source inventory: этот новый упаковщик не разрешает незаметно приложить свои изменённые исходники к старому R5 EXE. R5 manifest проверяется отдельно как историческая запись. Совпадение metadata не является доказательством честной компиляции: проверка воспроизводимости остаётся отдельным evidence Functional gate.

Каждый evidence record содержит `id`, относительный POSIX `path`, lowercase `sha256`, положительный `bytes` и `kind`. Пути разрешаются только внутри явно указанного EvidenceRoot; `..`, абсолютные/Windows paths и symlink components запрещены. Повторная ссылка на тот же физический файл под другим именем (включая hard link, если файловая система предоставляет идентификатор) запрещена; независимые файлы с совпадающими bytes допустимы. Нет загрузок URL или автоматического доступа к сторонней инфраструктуре. Лимиты: manifest/JSON receipt 1 MiB, 256 evidence records, 64 MiB на файл и 512 MiB суммарно. Хеширование потоковое: чтение каждого evidence ограничено заявленным размером плюс один байт проверки EOF; рост или усечение после stat отклоняется. Это не защита от всех конкурентных изменений файловой системы.

Допустимые kinds: `build_receipt`, `source_inventory`, `test_report`, `screenshot`, `recording`, `performance_report`, `security_report`, `review`, `owner_acceptance`. Они обозначают заявленный тип evidence; validator не превращает произвольный файл в подтверждённое видео или тест. Их содержание и соответствие критерию обязан проверить reviewer.

## Статусы сохраняются отдельно

Каждый checkpoint имеет ровно `status`, непустой `reason` и список evidence IDs. Статусы строго `PASS`, `FAIL`, `NOT_RUN`, `BLOCKED`; строки `NOT RUN`, `SKIP`, `GREEN` и bool недопустимы.

| Статус | Значение |
| --- | --- |
| PASS | Критерий заявлен выполненным; присутствует evidence соответствующего типа. |
| FAIL | Выполненная проверка обнаружила несоответствие. |
| NOT_RUN | Проверка или приёмка не выполнена/не записана. |
| BLOCKED | Выполнение или подтверждение критерия заблокировано указанной причиной. |

Категория содержит все обязательные checkpoints. Её объявленный статус должен совпадать с вычисленным: FAIL имеет приоритет над BLOCKED, затем NOT_RUN, затем PASS. Все подробные статусы и причины остаются в metadata; aggregate не стирает разницу между отсутствующей проверкой и обнаруженной ошибкой.

| Категория | Обязательные checkpoints |
| --- | --- |
| Functional | `backend_contract`, `cardinality_0_1_n`, `lifecycle`, `installation_recovery` |
| Visual | `real_application`, `themes_sizes_dpi`, `layout_flicker_fullscreen` |
| Interaction | `focus_not_activation`, `interruptible_motion`, `rapid_mixed_input`, `modal_back_reconnect` |
| Performance | `footprint`, `bounded_queues`, `active_frames`, `idle_cpu_ram`, `idle_redraw` |
| Security | `authorization_scopes`, `expiry_revocation`, `consent_policy`, `observer_single_controller`, `handoff_emergency_stop`, `audit_secret_protection` |

PASS Functional/Interaction требует `test_report`; Security — `security_report`; Performance — `performance_report`; Visual — `screenshot` на каждый checkpoint и как минимум одну `recording` для категории. Необходимость действительной записи взаимодействия не заменяется PNG отдельного кадра. Scope тестов, режимы, supported matrix и ограничения фиксируются в reason и самих evidence.

`known_issues` — явный ledger из id, HTTPS URL и assessment той же формы. Любой статус, кроме PASS, удерживает stable закрытым. PASS у issue означает зафиксированное разрешение с evidence; простого переименования его статуса без evidence недостаточно. Поздняя правка в другой ветке не разрешает дефект старого EXE.

`review` содержит reviewer и assessment. Для PASS reviewer должен отличаться от заявленных authors (без учёта регистра) и ссылаться на `review` evidence. `owner_ux_acceptance` отдельно содержит actor и assessment с evidence типа `owner_acceptance`. Это **уже действующее одобрение визуального эталона и разрешённого scope работы**, а не новая приёмка каждого EXE. Ссылка на ранее данную инструкцию владельца допустима и должна переноситься между сборками в её пределах. Новый commit или обратимое исправление сами по себе не создают требование повторно спрашивать разрешение.

Для текущей работы действует [owner-visual-baseline.md](../release-gates/owner-visual-baseline.md): владелец утвердил Companion 0.5.0 как эталон всей экосистемы и поручил автономную разработку. Frozen R5 честно сохраняет этот policy как PASS; это не подтверждает качество конкретного R5 бинарника. Соответствие кандидата эталону проверяет Visual gate, а техническую готовность определяют пять категорий, независимое review и незакрытые дефекты.

## Реальный замороженный R5

Manifest R5 связывает приложение `097875c2edcb35780bac149f30cbde65bb0cce01`, ExoUI `09c3abd4ce470fc8b1204d856c7a49240a53d714` и EXE `e520f5688291854384f3619de4d747ab069c56ea4de5caf1243fa714568c63fa`. Он ссылается на сохранённые Windows build/test/installer/R05 receipts, настоящий screenshot, raw frame/idle данные и shared Surface corpus. Файлы evidence не встраиваются в source checkout; EvidenceRoot должен содержать указанные в manifest относительные пути из экспортированного архива.

| Gate | R5 |
| --- | --- |
| Functional | BLOCKED: реальный R05 предоставляет workspace.list, а не полный жизненный цикл 0/1/N устройств. |
| Visual | NOT_RUN: provenance кадра известен; полная UX-приёмка и запись взаимодействия отсутствуют. |
| Interaction | FAIL: незавершённые shared input-contract scenarios из ExoUI #33. |
| Performance | FAIL: все пять idle runs сохранены, первый содержит длительную нагрузку 20,334995% одного ядра, причина не установлена (#1585). |
| Security | BLOCKED: полный реальный device/controller/consent lifecycle не предоставляется ограниченным контрактом R05. |
| Independent review | NOT_RUN для целостного release gate. Частичные code reviews не переименованы в полную квалификацию. |
| Owner visual baseline policy | PASS: уже утверждённый 0.5.0 эталон и автономный scope сохраняются. Новая приёмка каждого EXE не требуется. |

R5 gate валиден как запись кандидата; его stable-режим обязан завершаться отказом. Нельзя удалять run 1, выдавать меньшую медиану за исправление, заменять real infrastructure демонстрационными rows или применять результаты будущего ExoUI к старому EXE.

## Самостоятельная проверка

```sh
python scripts/quality_gate.py release-gates/companion-0.6.0-r5.json \
  --evidence-root /absolute/evidence-root \
  --application /absolute/R5/EmergMeshCompanion.exe \
  --exoui-lock EXOUI.lock.json --version 0.6.0
```

По умолчанию команда проверяет целостность candidate assessment; exit 0 не означает, что его gates прошли: читайте `status` и `stable_eligible`. Standalone CLI не получает включаемые source bytes, поэтому оставляет `source_binding=NOT_RUN` и не может разрешить stable. Окончательная проверка stable выполняется существующим `package.py`, который передаёт собственный замороженный source snapshot. Добавление `--release-mode stable` к standalone CLI вернёт exit 1 и сохранит подробное assessment в выводе. Invalid schema/hash/binding тоже возвращает nonzero, но не заявляет непроверенные статусы PASS.

```sh
python -m unittest discover -s companion/native/tests -p 'test_*.py' -v
```

Последняя команда выполняется из корня репозитория. Негативные проверки меняют evidence, EXE, lock, source inventory и build binding; удаляют категории/checkpoints; пробуют path escape, duplicate JSON keys, ложный aggregate, отсутствие записи действующего baseline policy и self-review. Интеграционные проверки вызывают тот же `package()` и убеждаются, что stable отказ не заменяет прежние выходные файлы, а изменение источника после фиксации не подменяет bytes Source ZIP. Синтетический положительный fixture явно помечен как unit test и не используется как квалификация приложения.

## Практические пределы доверия

При хешировании EXE и evidence идентичность открытого файлового дескриптора сверяется до первого чтения и повторно после чтения. Это ранний отказ при обнаруженной подмене, а не гарантия атомарности.

Gate проверяет структуру, полноту заявленных критериев, целостность конкретных файлов и совпадение бинарных/dependency pins. Он не аутентифицирует человека, не подтверждает правдивость текста review, не ищет незаявленные GitHub issues и не доказывает, что автор manifest ничего не скрыл. Это не криптографическая аттестация или подпись релиза. Независимый reviewer проверяет содержимое evidence и открытый ledger; действующие указания владельца определяют визуальный эталон и разрешённый scope. Документы и permissions других репозиториев не обходятся, новые полномочия из metadata не создаются.

URL записи known issue должен быть абсолютным HTTPS URL с непустым host, без credentials, пробельных/управляющих символов и некорректного порта. Доступность ссылки и истинность её содержимого проверяются reviewer, не validator.

Хеширование EXE ограничено размером из начального stat плюс один байт для проверки EOF; изменение размера во время чтения вызывает отказ. Размер из того же снимка используется для сверки build receipt. Это не защита от всех конкурентных изменений файлов; упаковщик отдельно сверяет хеш фактически упакованных байтов.

До и после хеширования EXE сравниваются идентификатор файла (если доступен), тип/режим, размер и времена изменения метаданных. Обнаруженная подмена или изменение при том же размере вызывает отказ. Проверка не является атомарным снимком файла и не гарантирует обнаружение всех конкурентных изменений.

До и после хеширования evidence сравниваются наблюдаемые идентификатор файла, режим, размер, времена изменения и разрешённый путь. Замена файла с теми же bytes или изменение метаданных отклоняются; это не атомарный снимок и не защита от всех конкурентных изменений.

JSON manifest и ExoUI lock читаются с ограничением размера; метаданные пути и открытого дескриптора сверяются до и после чтения. Обнаруженное изменение вызывает отказ. Это не атомарный снимок.

Хеширование EXE и evidence дополнительно сверяет метаданные открытого файлового дескриптора с исходным снимком пути до и после чтения. Подмена открытого файла даже при одинаковых bytes обнаруживается, если файловая система предоставляет различимые метаданные.

Перед возвратом решения candidate или stable Gate повторно проверяет путь и сохранённые метаданные каждого evidence-файла, включая неструктурированные материалы, а также метаданные manifest, EXE и ExoUI lock относительно исходной проверки. Это обнаруживает изменения во время последующих проверок, но не создаёт атомарный snapshot и не исключает изменения после финальной проверки.

Перед возвратом результата также повторно разрешается исходный путь EvidenceRoot и проверяется идентичность его каталога; перенаправление ссылки на другой каталог приводит к отказу.

Для candidate без assessment (NOT_RUN) метаданные EXE и ExoUI lock также проверяются совместно до возврата решения; это не превращает отсутствующую приёмку в PASS.

Чтение JSON ограничено первоначальным размером файла плюс один байт (не только общим лимитом формата); рост файла во время чтения отклоняется.

Ошибка первоначального разрешения EvidenceRoot (в том числе исчезновение каталога или цикл ссылок) возвращается как ошибка Gate, а не необработанное исключение.
