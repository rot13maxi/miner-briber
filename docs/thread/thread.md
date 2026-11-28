## Post 1 · Follow the money

How do you pay a Bitcoin miner in a token that lives on Solana?

MinerBriber lets a campaign fund a vault and offer a fixed reward for each qualifying Bitcoin block. The pool signals the campaign’s chosen bit. Anyone can bring the proof to Solana.

## Post 2 · Inside the block

Where does the miner put the Solana address? In the coinbase, Bitcoin’s first transaction in the block. The signal goes in the block header. A Merkle proof ties the two together, so even if someone copies your claim, the tokens still go to the address in the coinbase.

## Post 3 · Verify and pay

Solana checks the coinbase proof, the signaling header and 1–6 linked descendants. A successful claim pays once per campaign and height. The trust limit matters here. An admin supplies the expected difficulty, and a valid sequence of headers can come from a private fork.
