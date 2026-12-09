# Question bank

`bank.enc.json` holds every SHOTCLOCK trivia question and answer, encrypted with AES-256-GCM, because this repository is public.
The server decrypts it at boot with the `QBANK_KEY` environment variable (32 random bytes, base64). Without the key the server
still runs, but only the built-in Bomb Pops card deck is playable and `/health` reports `questionBank.loaded: false`.

The plaintext source (one question per line: `question|correct|wrong1|wrong2|wrong3`) and the build script live outside this repo.
To change questions, rebuild `bank.enc.json` with the same key and commit it. Never commit the key or the plaintext.
