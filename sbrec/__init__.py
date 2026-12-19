"""sbrec -- Starblast Game Recorder verification bench (Python side).

The recorder itself is the Tampermonkey userscript ``Recorder.js``.  This
package exists to *check* it: decode the same wire protocol, replay the same
stream as the game client, model the playback engine, find highlights and
produce human-readable reports.
"""

__version__ = "2.0.0"
