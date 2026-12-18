# SoundCard source used as test data

`soundcard_0_4_6_mediafoundation.py.txt` is the unmodified SoundCard 0.4.6
Windows backend source from the isolated R02 installation. It is not imported
as an installed backend. Its SHA-256 matches that installation's wheel
`RECORD` entry:

`5ab62ea6bd3d3d2ae495241e5e7b9de5cdbd9076d4809ebbadb1ea03f463dde6`

Upstream: <https://github.com/bastibe/SoundCard/blob/master/soundcard/mediafoundation.py>

Copyright and license: `LICENSE.SoundCard.txt`, BSD 3-clause, Bastian Bechtold.

The regression executes only the hash-verified `_Player.play` method against
fake render buffers. It demonstrates the original frame-count mismatch and
checks the one-expression correction. It never imports SoundCard, initializes
COM, enumerates devices or opens a real audio path. Native Windows acceptance
is a separate required step.
