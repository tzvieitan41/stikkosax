# Credits & Licenses — StikkoSax

StikkoSax uses real acoustic instrument recordings from open-licensed libraries:

## Real Saxophone Samples (Alto, Tenor, Soprano, Baritone)
- **Source:** [MTG Solo Saxophones](https://github.com/sfzinstruments/MTG.SoloSax) (built from the [Music Technology Group — Universitat Pompeu Fabra](https://freesound.org/people/MTG/) Freesound saxophone packs, SFZ adaptation by kinwie).
- **License:** [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/).
- **Modifications:** All loud notes and every second soft note per saxophone, re-tuned by measurement, trimmed to the attack and up to 3.6s, matched in loudness, and encoded to mono MP3 (96 kbps) (`tools/build_sax_bank.py`).

## Demo Accompaniment Piano (Grand Piano, Steinway B)
- **Source:** [Versilian Community Sample Library (VCSL)](https://github.com/sgossner/VCSL) by Versilian Studios LLC.
- **License:** [Creative Commons CC0 1.0 Universal (Public Domain Dedication)](https://creativecommons.org/publicdomain/zero/1.0/).
- **Modifications:** Selected 8 medium-velocity sustain notes (`C2`–`E4`), trimmed leading silence and tail to ~2.8s, and encoded to mono MP3 (96 kbps).

## Melody Recognition
- **Basic Pitch** note network (`models/basic-pitch.onnx`): Copyright 2022 Spotify AB, [Apache License 2.0](https://github.com/spotify/basic-pitch).
- **Open-Unmix UMX-HQ** vocal separation (`models/lead.onnx`): Stöter, Uhlich, Liutkus, Mitsufuji, [MIT License](https://zenodo.org/records/3370489). Converted to ONNX and quantized to 8 bit.
- **ONNX Runtime Web** (`vendor/`): Microsoft, [MIT License](https://github.com/microsoft/onnxruntime).
- Accuracy tests use [vocadito](https://zenodo.org/records/5578807) (CC BY 4.0); it is not part of the app.
