# MT: сравнение качества и стоимости перевода

`mt_benchmark.py` — отдельный benchmark process. Он не меняет `backends.py`,
профиль worker, системные службы или выбор модели в EmergMesh. Он использует
только заранее подготовленные локальные веса и токенизаторы, с offline flags
и `local_files_only=True`.

## Сравниваемые варианты

- **Marian CPU INT8, beam 1 и 4:** шесть моделей и шесть токенизаторов из
  существующего worker JSON загружаются один раз и остаются в памяти.
- **M2M100 418M CT2, beam 1 и 4:** один общий `Translator` и один
  `M2M100Tokenizer` обслуживают все шесть языковых направлений. CPU INT8 и
  GPU INT8/FP32 проверяются отдельными запусками; их измерения не смешиваются.

Для M2M100 `src_lang` устанавливается до `encode(add_special_tokens=True)`;
целевой языковой токен передаётся через CT2 `target_prefix`. Возвращённый
prefix проверяется на точное совпадение до удаления из отображаемого текста.
Вся последовательность изменения языка, кодирования, перевода и декодирования
защищена одним lock, поскольку токенизатор изменяемый. Это соответствует
[примеру CTranslate2 v4.4.0](https://raw.githubusercontent.com/OpenNMT/CTranslate2/v4.4.0/docs/guides/transformers.md)
и реализации
[M2M100Tokenizer в Transformers v4.46.3](https://raw.githubusercontent.com/huggingface/transformers/v4.46.3/src/transformers/models/m2m_100/tokenization_m2m_100.py).

## Исходные тексты и диагностические опыты

Основная выборка — существующие девять CC0 текстов
`corpus/tts_fixed/manifest.json`: по три текста RU/UK/EN. Каждый переводится
на два других языка: **18 случаев на beam, 36 warm измерений при одной
репетиции и beam 1/4**. Проверяются SHA256 исходных текстов и файла лицензии.
Похожие тексты на других языках не объявляются эталонными переводами.

`--include-diagnostics` добавляет четыре source cases:

| Наблюдавшийся префикс | Полный исходный текст для сравнения |
|---|---|
| `В древнем Китае использовали` → EN | Полный закреплённый FLEURS source reference того же sample |
| `However...` → UK | Полный закреплённый FLEURS source reference того же sample |

Эти тексты имеют отдельную provenance и CC-BY-4.0 attribution FLEURS.
Проверяются reference hashes и license evidence из существующего corpus.
Никакие WAV не загружаются, не записываются и не используются как голосовые
образцы. С диагностикой получается 22 source cases и 44 warm измерения.

Дополнительно запускаются два ограниченных двухшаговых опыта по фактически
наблюдавшимся ASR outputs:

1. `В древнем Китае использовали` + `уникальный способ обозначения`.
2. `Во всех научных` + `вопросах, включая психологию,`.

Для каждого beam сравниваются:

- `stateless_deltas`: каждый новый исходный фрагмент переводится независимо;
  итог соединяет полученные тексты одним пробелом.
- `cumulative_forced_prefix`: исходный текст накапливается; уже выданные
  целевые токены передаются как точный forced prefix без EOS. Для M2M100
  целевой языковой токен добавляется перед этим prefix. Новые токены
  выделяются как суффикс результата, а итоговый текст получается декодированием
  всей накопленной последовательности целевых токенов.

Опыт ограничен четырьмя chunks по 1000 символов, 512 входными токенами,
128 ранее выданными целевыми токенами и 384 токенами декодирования. Текущие
закреплённые опыты используют только два chunks. `new_text_preview` не
подменяет токены: отдельное декодирование суффикса может скрыть границу
частей слова. Forced prefix не может исправить уже выданное неверное слово
или преждевременную пунктуацию. В частности, первый перевод с пропущенным
глаголом может остаться ошибочным после продолжения. Это проверяемая гипотеза,
а не включённая runtime-функция и не гарантия улучшения.

## Подготовка и запуск

Сначала доступен полностью локальный план без импорта моделей, проверки GPU
или создания result directory:

```bash
python -m labs.voice_translation.mt_benchmark \
  --backend marian --plan --include-diagnostics
```

Все следующие команды являются примерами **отдельных benchmark launches**.
Ресурсное окно выбирает управляющий процесс. Он должен ограничить память и
runtime через существующий systemd/process supervisor и сохранить/восстановить
состояние служб, если для этого потребовалось согласованное освобождение
ресурсов. Сам benchmark не выполняет `stop`, `restart`, `kill`, установку пакетов
или конверсию. `--max-seconds` проверяет срок только между вызовами и не может
безопасно прервать зависший native inference. У внешне остановленного процесса
может остаться неполный JSONL без успешного `run_end`.

Marian, существующий worker config, CPU:

```bash
CUDA_VISIBLE_DEVICES='' /opt/emergmesh-speech/r02/venv/bin/python \
  -m labs.voice_translation.mt_benchmark \
  --backend marian \
  --config /opt/emergmesh-speech/r02/models/worker-models.all.json \
  --device cpu --compute-type int8 --cpu-threads 2 \
  --beams 1 4 --warmup 1 --repetitions 1 --include-diagnostics \
  --out /opt/emergmesh-speech/r02/results/mt-marian-cpu-01
```

M2M100 после отдельной проверенной конверсии, CPU:

```bash
CUDA_VISIBLE_DEVICES='' /opt/emergmesh-speech/r02/venv/bin/python \
  -m labs.voice_translation.mt_benchmark \
  --backend m2m100 --device cpu --compute-type int8 --cpu-threads 2 \
  --beams 1 4 --warmup 1 --repetitions 1 --include-diagnostics \
  --out /opt/emergmesh-speech/r02/results/mt-m2m100-cpu-01
```

M2M100 на явно выбранной физической GPU1, доступной этому процессу как
runtime device 0:

```bash
CUDA_VISIBLE_DEVICES=1 /opt/emergmesh-speech/r02/venv/bin/python \
  -m labs.voice_translation.mt_benchmark \
  --backend m2m100 --device cuda --device-index 0 --compute-type int8_float32 \
  --cpu-threads 2 --beams 1 4 --warmup 1 --repetitions 1 --include-diagnostics \
  --out /opt/emergmesh-speech/r02/results/mt-m2m100-gpu1-01
```

M2M100 defaults указывают на
`/opt/emergmesh-speech/r02/models/mt/m2m100-418m/{ct2,source}`.
При необходимости пути задаются отдельно `--model-path` и `--tokenizer-path`.
Для каждого запуска требуется новая выходная директория; существующие
результаты никогда не перезаписываются.

### Совместимость конвертера M2M100

Первый фактический запуск конверсии остановился с `AttributeError: ...
embed_scale` приблизительно через 17 секунд. Это ошибка API, а не наблюдавшийся
OOM. Заимствованный процесс конверсии использует Transformers 4.53.3,
Torch 2.7.1+cu118 и CTranslate2 4.4.0; рабочий inference runtime остаётся отдельным.

В [Transformers 4.53.3](https://raw.githubusercontent.com/huggingface/transformers/v4.53.3/src/transformers/models/m2m_100/modeling_m2m_100.py)
масштаб M2M100 находится в `encoder.embed_tokens.embed_scale` и
`decoder.embed_tokens.embed_scale`. [CTranslate2 4.4.0](https://raw.githubusercontent.com/OpenNMT/CTranslate2/v4.4.0/python/ctranslate2/converters/transformers.py)
читает `encoder.embed_scale` / `decoder.embed_scale`. Его `set_embeddings`
копирует необработанный `module.weight`, не вызывая `forward` слоя Transformers.
Поэтому добавление скалярного alias со значением 32 сохраняет прежнюю семантику
масштабирования; умножать веса или повторно применять `forward` не требуется.

`fetch_optional_models.py` запрашивает compatibility ID
`m2m100_embed_scale_alias_tf4.53.3_ct2_4.4.0` только для
`facebook/m2m100_418M@55c2e61bbf05dfb8d7abccdc3fae6fc8512fd636`.
Изолированный дочерний converter проверяет эти версии, классы модели и обоих
слоёв, `d_model=1024`, `scale_embedding=true` и скаляр 32 до изменений.
После проверки он добавляет только отсутствующие атрибуты двух загруженных
объектов. Изменения классов, файлов старого окружения, весов и `forward`
не выполняются. Для Marian и любого запуска без этого явного compatibility
ID поведение прежнее. Несовпадение версии, layout или существующего масштаба
останавливает конверсию.

Успешная конверсия обязана сохранить `converter-compatibility.json` и ту же
информацию в `emergmesh-conversion.json`: закреплённый источник, версии,
область изменения, оба alias и признаки неизменности весов/forward. Отдельный
compatibility file входит в инвентарь SHA256 выходных файлов. Повторный запуск
не принимает старый результат M2M100 без соответствующего evidence.
Unit tests проверяют guards, отсутствие частичного изменения при неверном
decoder, неизменность весов, no-op без opt-in и проверку receipt.
**Эта локальная проверка не заменяет фактическую повторную конверсию и MT
benchmark.** Ограничения 6 GiB `MemAvailable`, внешнего 5 GiB process limit,
CPU-only/offline и публикация результата только после успешной конверсии
сохраняются.

## Что записывается

`measurements.jsonl` сохраняет source-code hash, корпус/лицензии, конкретные
исходные тексты и их hashes, инвентарь фактически доступных model/tokenizer
files, версии пакетов, параметры beam/device/compute type, load timings,
выходные тексты и target tokens. Hash scan исключает неиспользуемый PyTorch
checkpoint из tokenizer directory, но прогревает файловый cache; поэтому
`cold_first_inference` означает первый inference после загрузки, а не
неконтролируемый аппаратный cold boot.

Первый inference учитывается отдельно на каждую resident модель. Затем
`--warmup` выполняется для каждого выбранного beam. Сама основная выборка и
incremental diagnostics записываются раздельно. Ошибка native вызова
сохраняется и останавливает запуск; результаты оставшихся случаев не
домысливаются. `summary.json` и финальные JSONL events указывают полноту
запуска и ожидаемое количество измерений.

Измеряются `encode_ms`, `native_translate_ms`, `decode_ms` и полное
`total_translation_ms`. CT2 вызывается синхронно (`asynchronous=False`).
Загрузка не включена в warm inference timing. GPU sampling даёт наблюдавшиеся
пики каждой физической карты, включая другие процессы; краткий пик между
samples может быть пропущен. Память карт не суммируется. `CUDA_VISIBLE_DEVICES`
и runtime index сохраняются, чтобы не спутать физическую GPU1 с runtime GPU0.

P50/P95 считаются методом nearest rank отдельно для каждого pair и beam на
основной CC0 выборке. При трёх случаях это маленькая выборка и явным образом
помечено. Source-prefix/full cases и cumulative experiments не включаются в
эти percentiles. **BLEU/качество и E2E latency остаются `null`**, а semantic
acceptance требует ручного сравнения. Быстрый неверный перевод не получает
положительной оценки только из-за скорости.

## Основание для выбора backend

Сравнивайте сохранность глаголов, существительных, отрицаний и чисел,
правильность целевого языка, связность двух последовательных фрагментов,
добавления/пропуски и поведение вопросов/восклицаний. Затем сопоставляйте
выигрыш с MT latency, памятью, конкуренцией за GPU1 и полным распределённым
аудиопрогоном. Рост beam может изменить и качество, и вычислительную цену;
улучшение нескольких текстов не доказывает превосходство для суржика,
code-switch или эмоциональной речи. Runtime backend выбирается отдельным
обоснованным решением после фактического бенчмарка.
