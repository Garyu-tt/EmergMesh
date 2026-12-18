# EmergMesh

Graph-driven, open-source-oriented infrastructure orchestration for isolated virtual desktops, identity, network, audio, support and recovery.

**Status: design / offline simulation. No production deployment.**

The repository contains only synthetic examples; real inventory, credentials, tenant identifiers and recovery keys must remain outside Git.

Core principles: desired/observed separation, authoritative adapters, tenant isolation, independent data plane, fenced failover, guaranteed resource floors, independently recoverable backups, review before deployment.

## Development Philosophy / Философия разработки

### Русский

Автор проекта определяет концепцию, архитектурное направление, технические требования и критерии качества. Он задаёт, какую систему мы создаём, какие задачи она должна решать и какие ограничения обязана соблюдать. За человеком остаются ключевые решения, координация развития и ответственность за результат.

Большие языковые модели (LLM) и автономные ИИ-агенты активно и открыто используются в рамках сознательно выбранной инженерной методологии. Они участвуют в исследованиях, проектировании отдельных решений, реализации, оптимизации, отладке, подготовке документации и тестировании. Роль ИИ и происхождение изменений документируются как естественная часть истории проекта.

Работа распределяется между несколькими независимыми ИИ-агентами. Они исследуют альтернативы, выполняют отдельные задачи, проверяют изменения друг друга и помогают обнаруживать ошибки в предположениях и реализации. Общие требования, согласованные контракты и история решений сохраняют связность проекта при параллельной работе.

Эксперименты, автоматизированные тесты и испытания на физическом оборудовании входят в цикл разработки. Для результатов фиксируются условия, версии и доступные свидетельства. Проверка отдельного компонента подтверждает только заявленный объём; выполненные испытания и предстоящие проверки обозначаются явно. Качество оценивается по воспроизводимости результатов, корректности реализации и работоспособности системы в её целевой среде.

В проект вложены значительные личные финансовые средства, вычислительные ресурсы и время. Эти вложения поддерживают длительную исследовательскую и инженерную работу, последовательную проверку гипотез и доведение решений до практического применения. Цель разработки — создавать понятные, проверяемые и работающие системы.

### English

The project's author defines its concept, architectural direction, technical requirements and quality criteria. They determine the system being built, the problems it must solve and the constraints it must respect. Key decisions, coordination and responsibility for the result remain with the human author.

Large language models (LLMs) and autonomous AI agents are actively and openly used as part of a deliberately chosen engineering methodology. They contribute to research, the design of individual solutions, implementation, optimization, debugging, documentation and testing. The role of AI and the provenance of changes are documented as a natural part of the project's history.

Work is shared among several independent AI agents. They explore alternatives, handle distinct tasks, review each other's changes and help identify errors in assumptions and implementation. Shared requirements, agreed contracts and a decision history keep the project coherent during parallel development.

Experiments, automated tests and testing on physical hardware are part of the development cycle. Results are recorded with their conditions, revisions and available evidence. A component check establishes only its stated scope; completed tests and pending verification are identified explicitly. Quality is assessed through reproducible results, implementation correctness and a working system in its target environment.

Significant personal funding, computing resources and time have been invested in the project. This investment supports sustained research and engineering, systematic testing of hypotheses and bringing solutions into practical use. The goal is to create understandable, verifiable, working systems.
