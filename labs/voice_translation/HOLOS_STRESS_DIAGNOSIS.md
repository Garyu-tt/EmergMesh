# Ukrainian stress diagnosis: ambiguous words reach a context-free fallback

Status: diagnosed locally against the exact pinned dictionary and source, using
the actual VM105 frontend measurement as the observed failure. No measured
frontend, benchmark, live adapter or model was changed by this investigation.
No additional native model run was performed.

## Observed case and reproducible cause

The actual `uk_expressive` case was `Чудово, вдалося! Дякую за допомогу!`.
Both repetitions produced `Чудо́во, вдало́ся! Дяку́ю за́ допомо́гу!`. The run
recorded three dictionary-resolved words and two fallback words. This is a
text frontend result, before Holos audio generation; changing the speaker
reference, GPU precision or native audio chunk size cannot correct it.

The retained frontend smoke measurement and the separate source/dictionary
diagnostic are private acceptance artifacts. The diagnostic SHA256 is
`4738818e401f862f34ffeebf4d453170d5936f15a347ece9cd2536ab575e002b`.
It records exact source hashes, decoded dictionary
entries and the actual measured output; it does not invent Stanza token tags
that the original run did not retain.

The selected dictionary SHA256 is
`c84b7add428b9fc1698b3abdac5a13f53361114d687eaa9b5e6116f1ca4fbbec`.
Its raw value for lowercase `дякую` is `02fe1167ff04fe1167ff`:

| Stress after character | Dictionary tags | Resulting word |
| --- | --- | --- |
| 2 | `Number=Sing`, `upos=VERB` | `дя́кую` |
| 4 | `Number=Sing`, `upos=VERB` | `дяку́ю` |

The two tag sets are identical. In the exact upstream
`find_accent_positions(..., OnAmbiguity.Skip)`, a parse either matches both
entries or neither. Both paths return an empty list. No change of POS tags,
case normalization or token offsets can make this dictionary record select a
single meaning. Forty-five explicit POS/number/case combinations reproduced
the empty result locally; the identical-tag argument also explains why this
is independent of the unavailable original token analysis.

The frontend then invokes the checked accentor's `process(word, mode='stress')`.
The source embedded inside `accentor-lite.pt` lowercases each word, encodes its
characters, runs a word-level LSTM and chooses one position with `argmax`.
It does not consume neighboring words or a meaning identifier. Calling this
same API with an entire sentence would still tokenize and predict each word
separately. The actual target result establishes that this fallback selected
the second position in the gratitude context.

The dictionary ambiguity corresponds to different meanings: `дя́кувати` for
gratitude and `дякува́ти` for serving as a church cantor. It is not evidence that
the dictionary contains an invalid spelling. A dictionary representation with
only POS/morphology cannot preserve that semantic distinction. The checked
compiler consumes form, grammatical tags and word class; it has no retained
sense/frequency field with which to rank these two records.

`Зу́стріч` is a separate case: this exact dictionary has only stress position 2
for `зустріч`. It did not follow the ambiguous-word fallback path. This
investigation does not classify all observed accents as erroneous merely
because a run was flagged for linguistic review.

## Smallest general improvement

Changing `Skip` to `First` globally would happen to select the desired entry in
this example, but would turn other homographs into dictionary-order guesses.
The upstream documentation explicitly describes that limitation. More POS
computation and passing a sentence to this same word-level fallback also do
not solve semantic ambiguity.

A separate reviewed snapshot should preserve the cause of an unresolved
decision instead of returning the same empty list for every case:

1. Retain the candidate stress sets and distinguish `unique_dictionary`,
   `pos_resolved`, `homograph_ambiguous` and `out_of_dictionary`. Continue to
   honor already validated explicit stress marks.
2. Introduce a bounded resolution interface receiving the whole normalized
   fragment, token offsets, available grammatical analysis and dictionary
   candidates. It may return only one of those candidates, with a named,
   versioned rule or model revision. Reject a resolver that changes spelling,
   shifts offsets or selects an impossible/non-vowel position.
3. Keep a small, separately licensed and reviewed **token-level** correction
   lexicon or contextual-rule file as an explicit control surface. Its scope
   and hash must be logged. It must not be a lookup of the three benchmark
   phrases, and a correction for one word family must not be described as a
   solution for all Ukrainian homographs. A gratitude rule needs both positive
   contexts and the church-role counterexample before activation.
4. Report unresolved ambiguity separately from model-predicted OOV stress.
   Do not claim linguistic validation because a fallback returned a vowel.
   If a route requires verified stress, reject unresolved cases with an
   explicit frontend diagnostic; an experimental best-effort route may retain
   a visibly unverified prediction. Keep private sentence contents out of
   ordinary server telemetry.

For a broader correction, a sentence-conditioned accent model or a dictionary
with usable sense/frequency metadata needs its own pinned license/assets and
evaluation. That is a model/data change, not a local API fix. No such candidate
was installed during this diagnosis.

The regression set should cover unseen sentences, lowercase/titlecase/uppercase
forms, the gratitude word family, a semantic counterexample, POS-resolvable
words such as `брати`/`дорога`, unresolved same-POS homographs such as `атлас`,
explicit supplied stress, unknown vocabulary and unchanged rejection of
numeric/mixed-language text. Evaluate stress choice separately from speaker
similarity, audio quality and end-to-end delay.

## Source provenance

- [Exact dictionary helper](https://github.com/patriotyk/ukrainian-word-stress/blob/d5b37ea0abe9711930d9c3b0b13edec5a0675512/ukrainian_word_stress/stressify_.py),
  SHA256 `35119b7b3207f26305299e565157219e88b534aea4f3bff91a1d973b32cd4724`.
- [Dictionary format and ambiguity policy](https://github.com/patriotyk/ukrainian-word-stress/tree/d5b37ea0abe9711930d9c3b0b13edec5a0675512),
  README SHA256 `c603cd3f4e754931c73920f0682f8892d2d03c5caecf18eadfdbbf139424ee02`.
- [Dictionary compiler](https://github.com/patriotyk/ukrainian-word-stress/blob/d5b37ea0abe9711930d9c3b0b13edec5a0675512/ukrainian_word_stress/compile_dict.py),
  SHA256 `1a60805909dd29db2b52472ea5ea0a1844e6ac45c173ecd4d828d4cee2a11e18`.
- [Pinned accentor package](https://github.com/egorsmkv/ukrainian-accentor/tree/3dff5ecd2ac91e879086c0e2a7f1ce079603c9f1),
  selected `accentor-lite.pt` SHA256
  `bae6a5919fd2bd1bbd7764f4691b5c9d95f8a4709f3f85cf0c0d693db6161f12`.
- [Dictionary meanings and forms, reproduced from СУМ-11](https://slovnyk.ua/index.php?swrd=%D0%B4%D1%8F%D0%BA%D1%83%D0%B2%D0%B0%D1%82%D0%B8).
  This linguistic reference is explanatory; its page was not copied into a
  runtime lexicon and no new dataset license is inferred from reading it.
