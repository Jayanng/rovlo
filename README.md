# Rovlo

**Stock today. Settle every sale.**

Supplier credit for small retailers, repaid inside every sale. A supplier stocks a shop on credit. A customer pays at the till. The payment splits on the terms both sides agreed, in two legs: the customer payment is confirmed first, then the supplier share settles against the advance as its own Fiber Network payment on the agreed cadence, and the shop keeps its margin. Until that second leg confirms, the share stays pending or due, never settled. Both sides read the same record at all times.

**Live on CKB testnet:** [Open Rovlo](https://rovlo-app.vercel.app) · Register as a supplier or a shop owner · Customers need no Rovlo account

![Rovlo landing page: Stock today. Settle every sale, with a 5 RVD sale splitting 3 RVD to the supplier and 2 RVD to the shop](docs/assets/landing.png)

*Landing page, live. Example numbers: 100 RVD advance, 60 percent supplier share, a 5 RVD sale splits 3 / 2.*

| At a glance | |
| --- | --- |
| Product | Supplier credit and per-sale repayment for small retailers |
| Settlement | Fiber Network payment channels on CKB testnet, recipient-confirmed |
| Network | 4 Rovlo Fiber nodes · 14 unique ready channels at the 2026-12-15 snapshot. See Live network snapshot |
| Assets | RVD testnet trial unit for debt and sales · CKB for channel capacity and routing fees · ccBTC channels in the mesh |
| Interfaces | Separate supplier and shop owner registration, navigation, and home screens |
| Proof | Real payment hashes, exact base-unit splits, operator-run end-to-end verification |
| Roadmap | Keysend and refund binding, stablecoin unit, local currency pay, supplier discovery, then swap, trampoline, and Cross-Chain Hub. Roadmap items live in this document only until they move money for real. See Roadmap |

## The problem

Small retail already runs on supplier credit. Stock arrives today and is paid for as it sells. The record of who owes what lives in notebooks, chat threads, and memory. Every disagreement costs trust, time, and trade.

Rovlo replaces that patchwork with one shared record: stock advanced, sales made, repayments settled, and what remains owed. Repayment happens inside the sale, so it never waits for a separate transfer, a visit, or a reminder.

## Money flow

![Rovlo money flow diagram: supplier advances 100 RVD of stock, customer pays 5 RVD at the till QR and that payment is confirmed first, then in a second leg 3 RVD settles to the supplier as its own Fiber payment and 2 RVD stays with the shop, debt falls from 100 to 97 RVD](docs/assets/money-flow.png)

*Two legs, each confirmed: the customer payment lands first, then the supplier share settles as its own Fiber payment. The diagram's automatic split is the agreed terms applied across those two payments, not one atomic payment.*

1. **The supplier invites the shop.** A supplier who already trades with a shop sets the terms once: the supplier share of each sale, the repayment cadence (per sale, end of day, weekly, or against an invoice), Funds to always keep, a grace period, a dispute window, a no-sale check-in, and the intended first advance with its goods. Rovlo generates one invite code and one join link for that shop. The shop pastes the code once, or opens the link, reviews the supplier and every term, and accepts or declines. The shop never creates terms. Stock clauses are part of the agreement: stock sells through Rovlo, a cash sale outside still owes the supplier share, and the supplier may pause the next advance. Funds to always keep must be stated as a figure, 0 protects no sale, and it may not pass the intended advance, since no sale could ever repay an advance smaller than the amount every sale is protected up to. Each code works once, stays open for the time the supplier chose, and can be revoked. A revoked, declined, expired or used code stays dead and says so plainly.
2. **Advance the stock.** After acceptance the supplier records the advance with its edited amount, goods and due date, and the shop confirms the stock arrived. Debt is zero until that confirmation. A 100 RVD advance opens 100 RVD of debt on the shared record. This is stock credit, not a wallet transfer to the shop. Debt is counted in RVD, so an obligation does not change size while it waits.
3. **Customer pays the till QR.** Each till has its own identity and QR code. The customer scans and pays from a Fiber wallet, with no Rovlo account. The shop owner types nothing in: the payment itself is the record. The customer needs a funded Fiber channel, since loose wallet balance cannot pay a till invoice until it sits inside a channel.
4. **The split is automatic, in two legs.** On per-sale terms, a 5 RVD sale at a 60 percent supplier share settles 3 RVD to the supplier, exactly 300,000,000 base units at 8 decimals, and the shop keeps 2 RVD. That is two payments, not one atomic split: the customer payment is confirmed first, then the supplier share goes out as its own Fiber payment, and the margin is what remains with the shop. When the supplier leg settles, debt falls from 100 RVD to 97 RVD. Until it settles, the 3 RVD share stays pending or due and the debt still reads 100 RVD. Debt never falls at the sale. Ten such sales repay 30 RVD, the shop keeps 20 RVD, and 70 RVD remains owed. Funds to always keep is a threshold, not a floor: a sale at or under it is protected in full and the debt does not fall, and a sale over it splits on the whole sale amount, so at Funds to always keep of 2 RVD a 3 RVD sale sends 1.8 RVD to the supplier and the shop keeps 1.2 RVD. The supplier share rounds down to the nearest 0.001 RVD and the remainder stays with the shop. On end of day, weekly, and invoice rhythms the share reads Due and the debt stays unchanged until settlement, exactly as a cash share does.
5. **Paid means recipient-confirmed.** A payment counts as Paid only when the receiving side confirms it, with a bound proof and a verifiable payment hash. Nothing is marked settled on the sender's word, and a hash alone is never treated as proof.
6. **Cash sales stay honest.** Rovlo cannot see a cash sale it never touches, so the shop records it and the supplier share becomes due until it is paid. A cash receipt carries no payment reference, and a protected sale receipt states the reason and Funds to always keep as it stood at that sale. A no-sale warning after 3 days is a check-in, not proof of bypass. The supplier can pause the next advance while till sales still split, and credit history from recorded sales supports a larger or faster restock.

## Two sides, two interfaces

Registration asks one question first: supplier or shop owner. The answer is stored on the account and shapes everything after it. Sign in stays the same for both.

![Supplier and shop owner interfaces: supplier home with Shops, Shares and Credit, shop home with advance outstanding, and the shop till QR screen](docs/assets/interfaces.png)

*Interface screens with example shop data. Live proof hashes are listed under Live proof.*

| | Supplier | Shop owner |
| --- | --- | --- |
| Registers with | Business name, what they supply | Shop name, shop location |
| Navigation | Home, Shops, Shares, Credit, Audit, Settings | Home, Partners, Tills, Sales, Receiving, Audit, Settings |
| Home answers | Shops supplied, advances out, owed to you, shares received | Advance outstanding, repaid so far, balance, next sale split |
| Key actions | Invite a shop with a code and join link, advance stock, pause or resume the next advance | Enter supplier invite code, show till QR, record a cash sale, fund receiving, read receipts |
| Never sees | Tills, receiving keys or sale recording | Term creation, or supplier totals for other shops |

Every inner page carries a back arrow that walks the path you came by, Home stays the root, and every sheet carries a back arrow that returns one step in a multi-step flow or closes to the page behind.

## Built on Fiber Network

Rovlo does not use Fiber as a badge. It runs its own Fiber nodes, settles real invoices, routes multi-hop, carries a UDT asset, receives through an LSP-hosted app channel, and shows supplier confirmation and the routing fee on the receipt. This table is the map anyone can check: what Fiber provides, what Rovlo uses it for, and where the proof sits.

| Fiber provides | Rovlo uses it for | Proof or honest status |
| --- | --- | --- |
| Payment channels on CKB | Instant off-chain sale and settlement payments between merchant, supplier, hub, and receiving service nodes | 4 nodes and 14 unique ready channels, listed with peers, assets, and balances under Live network snapshot |
| Multi-asset channels and UDT assets | RVD, a real UDT with its type script in every invoice, carries debt and sales; CKB carries channel capacity, reserves, and routing fees; ccBTC channels sit in the mesh | RVD issuance of 1,000,000 RVD on testnet, hash under Live proof |
| Invoices with recipient-side status | Every sale gets its own payment request; Paid is read from the receiving side, never from the sender | Sale and settlement hashes under Live proof; receipts show recipient confirmation |
| Multi-hop routing with gossip pathfinding and per-hop fees | Supplier shares route across the channel mesh with a fee cap and an explicit router fallback built from the channel graph | Settled receipts show supplier confirmation and the exact routing fee; sale and settlement hashes sit under Live proof and on the public proof pages |
| LSP-hosted app channels | A shop phone receives Fiber payments through an app-held channel, with no node on the phone; the app guides the first outgoing payment that creates receiving capacity | App-held sale and channel hashes under Live proof |
| Multi-part payments | A large supplier amount settles in one native supplier invoice that allows multi-part payment, travelling across routes when no single route carries it | Recorded throwaway run: 600 CKB across two routes that each carry 400 CKB, supplier invoice read Paid, total fee 0.60000001 CKB; the throwaway record is not held by the live nodes, so no live read is claimed for it. See Live proof |
| Keysend | Recorded run only: a small payout went straight to a supplier node public key, with no invoice round trip. Sending is switched off in the current build until each payout binds to an amount owed and a registered supplier key | Recorded 0.01 RVD keysend, fee 0.00001 RVD, payer balance change exactly 0.01001 RVD; no recipient confirmation is claimed, because keysend has none |
| Hold invoices | An advance is held where both sides can see it until the shop confirms stock arrived, inside a short window in hours; release opens the advance, expiry and cancel return funds to the supplier | 1 RVD held, disputed, then released on retailer confirmation; Rovlo holds the release key, so this is operator-trusted, not trustless escrow |
| Public testnet relays | The hub holds a ready CKB channel to bottle, a public Fiber relay, so the mesh connects to the public network instead of running as a closed simulation | 399 CKB on the hub side and 151 CKB on the bottle side at the 2026-12-15 snapshot, shown in the Live network snapshot in this README only; an outside payment into a till through that relay is not claimed as proven |
| Watchtower | Offline monitoring inside the native Fiber nodes | The watchtower actor runs in all four nodes and its RPC module answers on merchant, supplier, and hub; it is not in the LSP node's enabled RPC list, and actor logs show chain-lookup errors, so clean protection for every channel is not claimed |
| Exact base-unit amounts | Splits settle to the base unit, so a 60 percent share is exact, never rounded in display only | 3 RVD settled as exactly 300,000,000 base units |
| Trampoline routing | Light phones handing route finding to a helper node, so a basic phone can pay without carrying the full route search | Roadmap only, not live and not shown in the app |
| Cross-Chain Hub | A customer paying from Bitcoin Lightning while the supplier receives on Fiber, widening who can pay a till | Roadmap only, not live and not shown in the app |
| Stablecoin assets | A steadier payment unit for debt and sales, replacing the RVD testnet stand-in | Roadmap only, not live and not shown in the app |

![Large settlement in parts and hold invoice advance release screens](docs/assets/fiber-flows.png)

*Large settlement in parts and hold invoice advance release screens. Both live on testnet, with limits stated on screen. Keysend payout binding sits in the roadmap. Example shop data; proof hashes below.*

Two settlement legs, stated plainly: the customer payment and the supplier repayment are two separate, individually confirmed Fiber payments. Rovlo never claims an atomic split it cannot prove. The hold invoice is the honest path closer to conditional release, and its operator trust is stated on every state.

## Live network snapshot

Rovlo runs **4 Fiber nodes** on CKB testnet. Every channel below was funded by an on-chain transaction that locked its asset into the channel. Sale and settlement payments then move off chain inside the channel, which is how Fiber payments work. Channel opening, funding, and closing are the on-chain parts.

| Node | Role in Rovlo |
| --- | --- |
| Merchant | Shop-side settlement node. Receives till sale payments and pays supplier shares. |
| Supplier | Supplier-side settlement node. Receives supplier shares and large settlements. |
| Hub | Routing node between merchant, supplier, receiving service, and the public relay. |
| Receiving service (LSP) | App-held receiving for shop phones, so a shop receives Fiber payments with no node on the phone. |

**Snapshot read live on 2026-12-15 at 17:17 WAT: 14 unique channels in ChannelReady state.** Counted by channel, not by node view. The same channel appears in both peers' channel lists, so adding the node lists together double-counts it: merchant shows 6 ready views, supplier 5, and hub 14, which is 25 ready node-side views of the 14 unique ready channels below. Balances are the amount held on each side at the snapshot and move as payments settle. The receiving service also holds app-held shop channels, counted in its liquidity totals in the app rather than in this core mesh table.

| # | Peers | Asset | First peer balance | Second peer balance | State | Channel ID |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 1 | Merchant ↔ Hub | RVD | 830.963 | 169.037 | ChannelReady | `0x8029eecdc9f6a2df949abf04f99f8a0e59bef778560c8df4ac7d913cc1cde302` |
| 2 | Merchant ↔ Hub | CKB | 647.681 | 252.319 | ChannelReady | `0x472bcb81850bbec17f18ed15db8f865c19583550a66084e2b9a570a6aafcf2d1` |
| 3 | Merchant ↔ Hub | RVD | 829.95898 | 170.04102 | ChannelReady | `0x453b5cfe4c8c11a5fd1bbcea9dbf25dd90b2612115c4fb0ef9af40950644eac2` |
| 4 | Merchant ↔ Hub | ccBTC | 0.03999 | 0.01001 | ChannelReady | `0x6faade12dc3a6a93d43fb4330411215a85d1144a7d6ddb0eefd979ac077f9281` |
| 5 | Merchant ↔ Hub | CKB | 349.7218 | 150.2782 | ChannelReady | `0xb2c3c0518fc209df0ad5cfc05cbab6a7d9d2fa21a47d6f2f6ae16c5eb4f588d6` |
| 6 | Merchant ↔ Hub | CKB | 347.5856 | 152.4144 | ChannelReady | `0x7b3e9fd8dee308d4b92b032dbd7a184a549dd5c3fe9f126a18b41f31fdec49e0` |
| 7 | Supplier ↔ Hub | CKB | 400 | 100 | ChannelReady | `0x17f19f2b94953cfde05c3933551905bd7968ecdbfe354919569b3dfe6f83b44d` |
| 8 | Supplier ↔ Hub | RVD | 723.819 | 276.181 | ChannelReady | `0x26a6c3bb6ea19facd63b50fe5ac117a21994961dd74a8534f4cbb2f4e9307727` |
| 9 | Supplier ↔ Hub | ccBTC | 0.01 | 0.04 | ChannelReady | `0x3dd51f1de43a93a8a526045c00221bd8e86f8bb609cb5b8e25eed7d8ed98a0f2` |
| 10 | Supplier ↔ Hub | CKB | 375.1 | 124.9 | ChannelReady | `0x2a39763c35ccfe55a86b0196cc86272b82653667070e4f40c30ba90738d1c427` |
| 11 | Supplier ↔ Hub | CKB | 399.4 | 100.6 | ChannelReady | `0x94e981e8a7ab7fac04d13c4c2951c6e133728c6966938ea83c7d052b59b5de6c` |
| 12 | Hub ↔ bottle public relay | CKB | 399 | 151 | ChannelReady | `0xc9fa02f8dd095abf3b5e829d752c15745d245f11788d9817c94f01d574135ed8` |
| 13 | Hub ↔ Receiving service | RVD | 929.845 | 570.155 | ChannelReady | `0x4fb96b1e4b40fe24e3cd013b2eab05171a3eb1bf802d3579c04ac4e1469cd575` |
| 14 | Hub ↔ Receiving service | CKB | 500 | 900 | ChannelReady | `0xb0d08034c3210f8cd1788958191ad3bd270e1ee201a9fd205a78c8d3727e9ebc` |

One further hub channel is closed and waiting for on-chain settlement, so it is not counted as ready: Hub ↔ Receiving service, RVD, 460.855 on the hub side and 539.145 on the receiving side at the snapshot, channel `0x5f7af5911cbf04c4e9a800bfa76c2aa8cf2e718ba06bf2a44a3d8e3b3cbf2ab2`.

## Liquidity, trust, and what is next


- **Liquidity:** Receiving shows the shop one readiness line, its own balance, and its own room to receive. Full network proof lives in this README only, never on a shop or supplier page, so party pages carry only their own business.
- **Balance in either asset.** The app shows balance as RVD or CKB, each as its own asset, never converted into the other. Paying a sale in RVD is live. Paying in CKB stays disabled until supplier and shop agree a CKB rate, because no rate is guessed.
- **Shop trust without fake detection.** Agreed stock terms, cash share due from real cash sale obligations, supplier pause of the next advance only, and credit history from real records. Nothing claims to detect a cash sale Rovlo never touched.
- **Next steps live in the roadmap only.** Local currency pay (NGN, GHS, KES, ZAR, UGX, TZS, XOF, XAF), stablecoin payments, Cross-Chain Hub, trampoline routing, RVD to CKB swap, keysend binding, and refund binding are not shown in the app until they move money for real. The order and the proof each step needs are set out under Roadmap.

## Sign in and funding

- **Email code or password.** Sign in with a 10-minute email code (5 tries, 60-second resend wait) or a password beside it, so nobody is locked out when email is slow. Register and sign in are separate screens, and no one enters the app without an account.
- **Wallet as a second option.** Registration shows no app navigation and no wallet option until the account exists, and the typed business or shop name is the name every later screen uses. Inside sign in, a CKB wallet can enter an existing account by signing a message, and a wallet can be linked from inside the account. JoyID with passkey is recommended. UTXO Global, REI, MetaMask, OKX, and UniSat connect through the CCC connector, with bridged wallets labelled as bridged, never presented as CKB-native. The same wallet always reaches the same shop, a wallet linked to one shop is never moved silently, and email accounts are never merged automatically.
- **A clear fund path.** Rovlo creates a receiving wallet inside the app and shows its address with live CKB and RVD balances. Fund it from a connected wallet in one approval, or send to the receiving address by QR or copy. Testnet CKB comes from the faucet. Customers claim 100 trial RVD and 170 testnet CKB into their own wallet from the landing footer, once per wallet every 24 hours. The app then opens the receiving channel from inside Rovlo.
- **Customer pay links.** A shop can send one sale as a payment link that stands for 60 minutes, bound to one backend invoice. The customer opens it with no Rovlo account and sees the shop, the till, the amount, and the state, and nothing from behind the counter: no supplier, no split, and no debt. The shop reads only that the customer opened the link. One customer holds the link while paying, the customer pays exactly the shop amount with Rovlo covering the verified routing fee back to the same channel after confirmation, and the link reads paid only when the receiving side confirms, with the proof hash standing even if the shop relationship later closes. A fresh wallet claims 100 trial RVD and 170 testnet CKB by proving the wallet with a signature, JoyID or Rabby, once per wallet every 24 hours; that claim can start a sale of at most 99.50248756 RVD, because the ready balance first carries the sale plus exact routing-fee headroom, 0.5 percent capped at 1 RVD before Rovlo covers the fee back, and a larger sale needs balance already held or balance already held gathered into one ready channel. Rabby runs through its EVM signing shape; device support is stated only as far as the wallet in hand proves it.
- **Push notifications.** Each side can turn on browser push per device for its own events: sale settled, advance confirmed or received, receiving low for shops, and supplier invites, with an optional Monday weekly summary. Choices save to the account, a test notification proves the device, and tapping a notification opens the matching screen. On iPhone the app must be added to the Home Screen first.

## Live proof

Real CKB testnet results from the current build, not illustrations. Amounts use 8 decimals; 100,000,000 base units equal 1 unit. Proof comes in two kinds, and each is verified the way that kind allows. On-chain transactions open in the CKB testnet explorer. Fiber payment hashes settle inside payment channels, off chain by design, so they do not appear in the explorer; each hash below opens its public proof page in the live app, which names the evidence it could read: a live receiving-side read where the node still answers, a stored record, recorded evidence labelled recorded, or a channel state read live. Recipient confirmation is claimed only on a live receiving-side read. The operator-run verification below also runs the loop on the operator mesh and prints fresh hashes.

**On chain, click to verify in the explorer**

| Proof | Transaction |
| --- | --- |
| RVD issuance, 1,000,000 RVD | [`0x9f2c96b493a96ef601506d627a5782ff9838347fc3dfb0e6e63973809ed5325c`](https://pudge.explorer.nervos.org/transaction/0x9f2c96b493a96ef601506d627a5782ff9838347fc3dfb0e6e63973809ed5325c) |
| Channel funding transaction | [`0x60af074997e2bbc3d8cd1cfaf66fb6190cf3e1bf1e87623d5bf841fda9a4f06f`](https://pudge.explorer.nervos.org/transaction/0x60af074997e2bbc3d8cd1cfaf66fb6190cf3e1bf1e87623d5bf841fda9a4f06f) |

Both were read back from the CKB testnet node as committed on 2026-12-15.

**Inside Fiber channels, click to open each proof page**

The proof page badge separates a live recipient read from a stored record, recorded evidence, and a ready channel. Rows marked recorded carry recorded evidence; they claim no live recipient read unless the page itself shows one.

| Proof | Payment hash |
| --- | --- |
| Sale payment, recorded run: receiving side read Paid when recorded, with a live read shown on the page where the node still answers | [`0x1146689f3849e4344037544e8b2176849dcb68db75fb4d99874e6a53520ba125`](https://rovlo-app.vercel.app/#/proof/0x1146689f3849e4344037544e8b2176849dcb68db75fb4d99874e6a53520ba125) |
| Supplier settlement, recorded run: exactly 3 RVD (300,000,000 base units), supplier side read Paid when recorded, with a live read shown on the page where the node still answers | [`0x6859fc8371b94eb416f4c99c20a18998d4484723d279eba646a859ad8f9a6fbc`](https://rovlo-app.vercel.app/#/proof/0x6859fc8371b94eb416f4c99c20a18998d4484723d279eba646a859ad8f9a6fbc) |
| App-held sale into a shop channel, recorded run: balance +5 RVD exactly | [`0x21dfa4adab7ad943fa5f1fbc9b7faae6cccd7812d812027a80953052c4eb4b5e`](https://rovlo-app.vercel.app/#/proof/0x21dfa4adab7ad943fa5f1fbc9b7faae6cccd7812d812027a80953052c4eb4b5e) |
| App-held channel, channel state read live from the node that holds it, not a payment | [`0xd0faf62ab3fef74958a85548b0cd3e39db9c23f8d7387759aaf5b975359d987c`](https://rovlo-app.vercel.app/#/proof/0xd0faf62ab3fef74958a85548b0cd3e39db9c23f8d7387759aaf5b975359d987c) |
| Large multi-part payment, recorded throwaway run: 600 CKB across two routes that each carry 400 CKB, supplier invoice read Paid, total fee 0.60000001 CKB. The throwaway record is not held by the live nodes, so the proof page states the recorded evidence and claims no live read for it | [`0xfd675bba157a29a012f6e24f9cd461ac71f1ef988744a9f35e188336265dd09b`](https://rovlo-app.vercel.app/#/proof/0xfd675bba157a29a012f6e24f9cd461ac71f1ef988744a9f35e188336265dd09b) |
| Keysend payout, recorded run: 0.01 RVD to the supplier node key, fee 0.00001 RVD, payer balance change exactly 0.01001 RVD, no recipient confirmation claimed, because keysend has none | [`0xbcffa746efcf16df88c91654660721767b124004cc609148cba772ec4910a80e`](https://rovlo-app.vercel.app/#/proof/0xbcffa746efcf16df88c91654660721767b124004cc609148cba772ec4910a80e) |
| Hold invoice, recorded run: 1 RVD held, disputed, then released on retailer confirmation and the advance opened, with Rovlo holding the release key | [`0xb6ae3bb1a1277d028a255ec809cc6f2863af3964ada4eac99b9637fb8fc8d142`](https://rovlo-app.vercel.app/#/proof/0xb6ae3bb1a1277d028a255ec809cc6f2863af3964ada4eac99b9637fb8fc8d142) |

Live mesh state, no account needed: [backend health](https://rovlo-app.vercel.app/backend/health) answers with settlement enabled. The dated node and channel count is under Live network snapshot.

The full loop also runs end to end on the operator mesh: the verification script in `verification/` runs merchant registration, a confirmed advance, a Fiber-paid sale, the 60 percent supplier settlement, receipts, and app-held receiving against the live testnet mesh, then prints the hashes.

Current checks, rerun 2026-12-18: contract tests 36 total, 33 pass, 0 fail, 3 skipped local live-backend checks. Backend suites that run without live nodes pass 166 of 166: customer pay link 27 of 27, supplier invites 10 of 10, trial claim 14 of 14, security refusals 24 of 24, public proof 2 of 2, funds to keep 11 of 11, registration 3 of 3, trust 1 of 1, CORS 11 of 11, email code 9 of 9, wallet 2 of 2, waitlist 3 of 3, router 11 of 11, receipt route 4 of 4, liquidity 6 of 6, push 8 of 8, large settlement 7 of 7, keysend 6 of 6, hold invoice 7 of 7. App checks pass 79 of 79. Suites that need live local Fiber and LSP nodes are not run against the live mesh. At the 2026-12-15 17:17 WAT snapshot the mesh held 14 unique ready channels across 4 nodes, listed under Live network snapshot.

## Try the demo path

1. Open [Rovlo](https://rovlo-app.vercel.app) and tap Get started to register as a supplier or a shop owner, or Sign in if you already have an account.
2. As the supplier, open Invite a shop, set the terms and the intended first advance, and generate the code and join link. As the shop owner, paste the code once on Partners, review every term and the stock clauses, and accept.
3. As the supplier, record the advance with its edited amount, goods and due date. As the shop owner, confirm the stock arrived. Debt starts at that confirmation, not before.
4. Create a till, show its QR code, and record a sale.
5. Watch the receipt move from waiting to settled on the shop owner or supplier view, with the supplier share, shop margin, exact routing fee, and recipient confirmation shown there.
6. Open Receiving for liquidity health, the receiving wallet, channel capacity in CKB, and the fund path. Open Audit to cross-check the balance against the record. As a supplier, open Shops, Shares, and Credit instead: the same record, from the other side.

**Try it, no shared credentials.** Rovlo publishes no demo password and no shared demo account, because a shared account would put one visitor inside another visitor's record. Register two accounts with two email addresses, one as supplier and one as shop owner, then walk the path above: the supplier invites the shop with a code and join link, the shop pastes the code once and accepts the exact terms, the supplier records an advance, the shop confirms the stock arrived, then create a till and record a cash sale to see the supplier share become due with no funds needed. As a customer, claim 100 trial RVD and 170 testnet CKB into your wallet from the landing footer. That claim is a faucet only and pays nothing. Then scan the shop QR code for a sale the shop created, connect the same wallet on the pay page, make the claimed balance ready, and pay exactly the shop amount. Rovlo covers the verified routing fee back to the same channel after the shop confirms, so the ready balance after is the balance before minus the shop amount. The supplier share and shop margin settle behind the counter and show on the shop owner and supplier views, not on the customer receipt. The public health read needs no account at all: `GET https://rovlo-app.vercel.app/backend/health`.

## Architecture

![Rovlo architecture diagram: supplier app, shop app, and customer over the Rovlo records service, over the Fiber mesh, LSP receiving, and the public relay channel](docs/assets/architecture.png)

| Part | Role |
| --- | --- |
| `src/` app | Mobile-first web app for suppliers, shop owners, and checkout, with a full desktop layout and separate interfaces per side. |
| `backend/` | Records service: merchants, supplier invites, tills, relationships, advances, sales, obligations, receipts, wallet sign-in, trust terms, and Fiber settlement. SQLite storage, Node.js. |
| `contract/` | Shared interface contract (version 2.19.0, 104 endpoints): status words, record shapes, and the tests both sides run. |
| `verification/` | Operator-run end-to-end proof of the product loop on a live Fiber testnet mesh and LSP node. |
| `docs/assets/` | Product diagrams and screenshots. |
| Fiber mesh and LSP | Merchant, supplier, hub, and LSP nodes on CKB testnet (Fiber v0.11.0-rc2) carrying CKB, ccBTC, and RVD channels. |

The live deployment runs the backend, database, and Fiber nodes on a dedicated server under service supervision, with the web app served same-origin in front of it. Channel state lives in one home only.

More product detail: corrections both sides confirm, disputes inside the agreed window, refund requests answered honestly while shop-node refund sending is switched off until the refund invoice binds to the customer who paid, wallet backup and restore that names a lagging channel state instead of failing silently, scoped API keys and signed webhooks for shops running their own till software, and a landing notify list that stores an email once and answers honestly.

## API

The app and business software such as a point-of-sale system or a bookkeeping tool work through the same records service and the same rules. The shared contract in `contract/` (version 2.19.0) names all 104 endpoints with the method, path, caller role, and authentication each one requires, and both sides run its tests. Amounts are integer base units as strings, timestamps are UTC, list endpoints paginate by cursor (`?limit=1..100&cursor=<opaque>`, answering `{ items, nextCursor }`), and errors carry a stable code, a plain message, details, and a retryable flag.

| Area | Endpoints | Who calls |
| --- | --- | --- |
| Public | `GET /health`, `GET /config`, `GET /tills/:tillId`, `GET /proof/:paymentHash`, `POST /waitlist` | Anyone, no credential |
| Sign in | `POST /merchants`, `POST /auth/session`, `POST /auth/otp/request`, `POST /auth/otp/verify`, `POST /auth/wallet/challenge`, `POST /auth/wallet/verify` | Anyone; wallet link and list routes take a session |
| Supplier invites | `POST /supplier/invites`, `GET /supplier/invites`, `POST /supplier/invites/:id/revoke` | Supplier account only. Creation answers with the plain code once; lists carry a code hint, never the code |
| Shop invite review | `POST /shop/invites/preview`, `POST /shop/invites/accept`, `POST /shop/invites/decline` | Shop account only. Preview reads the supplier and exact terms without using the code up; a dead code answers with its true state |
| Relationships | List, accept, read, terms propose, confirm and decline, pause, resume, trust terms, advance pause and resume, close. A terms proposal waits 7 days: both sides confirming applies the new terms to new sales only, a decline or an expiry leaves the current terms standing, and a newer proposal replaces the waiting one | Signed-in parties, role read from the relationship record |
| Advances, sales, settlement | `POST /advances`, confirm, dispute; `POST /sales`, cancel, fresh invoice, refund, app-held payment, cash payment; `GET /payments/:paymentHash`; obligations list, read, retry, dispute, adjust and confirm; receipts and audit events | Session, plus scoped API keys on the routes below |
| Advanced Fiber flows | Large multi-part settlement, keysend payout, hold invoice fund, confirm, cancel, and dispute under `/relationships/:id/`. Keysend sending is switched off. Documented in the contract; sending stays switched off | Signed-in parties only |
| Business software | `POST`, `GET`, `DELETE /api-keys` and `/webhooks` | Session only, so a key can never manage keys or subscriptions |
| Trial claim | `POST /trial/claim` | Anyone claims 100 RVD and 170 testnet CKB to a wallet once per 24 hours; the claim pays nothing and the customer then scans the shop QR code and connects the same wallet on the pay page |
| Customer pay link | `POST /sales` with `payLink: true`, `POST /sales/:id/pay-link`, `GET /pay/:token`, `POST /pay/:token/reserve`, `POST /pay/:token/release`, `POST /pay/:token/payment`, `POST /pay/:token/fee-cover` | The shop mints with its session and reads opened only; the customer needs no account to open the link, the link token is shown once with only its hash stored, and Rovlo covers the verified routing fee back to the paying channel so the customer net cost is the shop amount only |
| Customer wallet | `POST /customer/wallet/challenge`, `POST /customer/wallet/verify`, `POST /customer/claim`, `GET /customer/claim`, `POST /customer/lsp/config`, `POST /customer/lsp/registration`, `POST /customer/lsp/accept-channel` | A signed wallet proof opens a 30-day customer session bound to that wallet lock, never a merchant session |
| Receiving and push | `GET /lsp/config`, `POST /lsp/registration`, `GET /liquidity`, top-up requests, push config, preferences, subscriptions, and test | Signed-in merchant |

**Authentication.** A session token from email code, password, or wallet sign-in travels as a bearer token. An API key acts as the merchant who created it, arrives as a bearer token or in the `X-Api-Key` header, and carries scopes: `sales.create`, `advances.create`, `records.read`, and `settlement.read`. Every party check still applies to key calls, a call outside its scopes answers 403 with the required scopes named, and routes outside the scoped table refuse keys outright. The key secret starts with `rvk_live_`, appears once in the creation response, and only its hash is stored. Revoking takes effect on the next request.

**Writes are safe to retry.** Write endpoints accept an `Idempotency-Key` header: repeating a write with the same key returns the first result and never applies twice, and a repeat arriving while the first write still runs is refused as a conflict so the caller retries with the same key. The secret-bearing creates (supplier invite, API key, webhook, LSP registration, pay link mint, customer session, and customer channel registration) refuse the header, because their responses carry a secret and are never stored for replay. Pay link attempt calls and the customer claim refuse it too, because their answers are a live state. A sale created with a pay link replays with no link token in the stored answer. Sales and obligations carry a version number, and a write may pass `expectedVersion` to guard against stale reads.

**Webhooks.** A merchant subscribes an HTTPS endpoint to `sale.paid`, `obligation.settled`, `obligation.pending`, `sale.refunded`, `advance.confirmed`, and `obligation.disputed`. Each delivery posts one JSON body with `Rovlo-Signature`, `Rovlo-Event`, and `Rovlo-Delivery` headers. The signature is HMAC-SHA256 over `<unix seconds>.<body>`, and receivers verify it with `verifyWebhookSignature` from the contract package. Deliveries are at-least-once with a stable delivery identifier across retries, so a receiver drops repeats by identifier. An address resolving to a private or reserved network is refused at creation and again before every delivery.

```sh
# Public health, no account needed
curl https://rovlo-app.vercel.app/backend/health

# Create a 5 RVD Fiber sale from till software, safe to retry
curl -X POST https://rovlo-app.vercel.app/backend/sales \
  -H "X-Api-Key: rvk_live_..." \
  -H "Idempotency-Key: pos-sale-1" \
  -H "Content-Type: application/json" \
  -d '{
    "tillId": "till_...",
    "relationshipId": "rel_...",
    "amountBaseUnits": "500000000",
    "asset": {
      "code": "RVD",
      "decimals": 8,
      "udtTypeScript": {
        "codeHash": "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
        "hashType": "type",
        "args": "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000"
      }
    },
    "paymentMethod": "fiber"
  }'
```

The sale answers with a live Fiber invoice and QR payload. It reads Paid only when the receiving side confirms, and the supplier obligation then settles on its own leg. Full endpoint detail lives in `backend/README.md`, and the contract rules both sides follow live in `contract/README.md`.

## Security

- **Roles come from records, never from requests.** Inside each relationship a merchant is supplier or retailer, and the service enforces that role on every call. A wrong-role call answers 403 with the required role named and lands on the audit trail. A merchant who is not a party to a relationship is answered 404, the same as a record that does not exist, so records cannot be probed.
- **Secrets are shown once and stored hashed.** Passwords are hashed with scrypt and a per-password salt. Session tokens, email codes, API key secrets, and webhook secrets are stored only as hashes, compared in constant time where a comparison happens, and never returned by list endpoints. Email codes live 10 minutes with 5 tries, and the code request answer never reveals whether an account exists.
- **Wallet identity is proven, never asserted.** Wallet sign-in and linking run through one-time, purpose-bound challenges that expire in 10 minutes. A wallet already linked to one shop is refused elsewhere and never moved silently, and accounts are never merged automatically.
- **Rate limits and exact origins.** An API key allows 120 calls per minute, a session or public caller 300, answering 429 with a `Retry-After` header. Cross-origin browser access is an exact-origin allowlist with no wildcards, and settlement RPCs are not exposed to the public internet.
- **Money rules fail closed.** Paid is read from the receiving side only. A settlement retry reconciles first, so a payment that already landed settles instead of paying twice. Shop-node refund sending is switched off until a refund invoice binds to the customer who paid, so no refund leaves the shop node on an unchecked invoice. Webhook receivers on private networks are refused. Every state change appends an audit event, and the audit screen cross-checks confirmed advances minus settled shares against the outstanding figure it shows.
- **Safeguards stated where they apply.** This is a testnet build, so RVD carries no cash value, the hold invoice release key sits with Rovlo as operator, app-held receiving depends on monitored operator liquidity, and watchtower protection is tracked until it is proven clean for every channel. Each safeguard and its roadmap step are set out under Safeguards by design below.

## Quickstart

Requirements: Node.js 24 or newer for the app, backend, and verification, and Fiber nodes reachable over JSON-RPC for live settlement.

```bash
# App
npm install
npm run dev          # local development
npm run build        # production build

# Shared contract: the backend builds against it
cd contract
npm install
npm run build
cd ..

# Backend
cd backend
cp .env.example .env
npm install
npm run build
npm start            # API on PORT, 8787 by default
cd ..

# Tests
cd backend && npm test                          # backend suite
cd ../contract && npm run build && npm test     # contract suite
cd ..

# End-to-end proof, operator-run against a live Fiber testnet
# mesh and LSP node (see verification/README.md)
cd verification
npm ci
node verify.mjs
```

Point the app at a backend with `VITE_ROVLO_BACKEND_URL` before building. See `backend/README.md`, `contract/README.md`, and `verification/README.md` for configuration in full.

## Configuration

Copy `backend/.env.example` to `backend/.env` and fill it in. No secret belongs in the repository, and the example file carries names and safe defaults only.

| Setting | Purpose |
| --- | --- |
| `PORT`, `ROVLO_DB_PATH` | API port (8787 by default) and the SQLite records file |
| `FIBER_MERCHANT_RPC`, `FIBER_SUPPLIER_RPC`, `FIBER_HUB_RPC` | The three settlement Fiber nodes the backend reads and pays through |
| `ROVLO_LSP_RPC_URL`, `ROVLO_LSP_WS_URL`, `ROVLO_LSP_OPERATOR_TOKEN`, `ROVLO_LSP_NODE_CONFIG`, `ROVLO_CKB_RPC_URL` | App-held receiving through the hosted LSP node. Without the token and node configuration, the LSP endpoints answer that app-held channels are not available on this server |
| `ROVLO_NETWORK`, `ROVLO_EXPLORER_BASE_URL` | Public network name and chain explorer base served by `GET /config` |
| `ROVLO_CORS_ORIGINS` | Exact https origins allowed to read the API from a browser, comma-separated, no paths. Empty means same-origin only |
| `ROVLO_RATE_LIMIT_PER_MINUTE`, `ROVLO_API_KEY_RATE_LIMIT_PER_MINUTE` | Per-minute call limits for sessions and public callers, and for API keys |
| `ROVLO_TRIAL_FAUCET_KEY` | Issuer wallet key for landing-footer trial claims: 100 RVD and 170 testnet CKB, once per wallet every 24 hours. Without it, claims answer unavailable |
| `ROVLO_PAY_LINK_RATE_LIMIT_PER_MINUTE`, `ROVLO_CUSTOMER_CLAIM_RATE_LIMIT_PER_MINUTE`, `ROVLO_CUSTOMER_PROOF_RATE_LIMIT_PER_MINUTE` | Per-minute limits for customer pay link calls per caller and link, signed customer claim calls per caller, and customer wallet proof calls per caller |
| `ROVLO_VAPID_PUBLIC_KEY`, `ROVLO_VAPID_PRIVATE_KEY`, `ROVLO_VAPID_SUBJECT` | Web push sender identity. Without all three, push reads as not configured and the rest runs as before |
| `ROVLO_WEBHOOK_*`, `ROVLO_PUSH_INTERVAL_MS`, `ROVLO_LSP_EPOCH_DURATION_MS`, `ROVLO_LSP_MIN_SHUTDOWN_FEE_BASE_UNITS` | Delivery retry timing, push worker interval, and LSP channel terms |
| `VITE_ROVLO_BACKEND_URL`, `VITE_ROVLO_CKB_RPC_URL` | App build-time backend address and CKB RPC override |

## Testing

- **Contract tests** (`contract/`): build first, then `npm test`. The suite checks the endpoint list, status words, record shapes, validation, and webhook signature verification both sides rely on. Checks that need a live backend skip themselves when none answers.
- **Backend suites** (`backend/`): `npm test` builds, then runs CORS, health, ledger, settlement, API keys and webhooks, LSP, app-held receiving, email code, wallet, waitlist, router, receipt route, liquidity, push, large settlement, keysend, hold invoice, proof, trial claim, customer pay link, and supplier invite suites. Suites that need live Fiber and LSP nodes run against the configured mesh and are never pointed at the live demo records.
- **App build**: `npm run build` typechecks and builds the production bundle.
- **End-to-end proof** (`verification/`): operator-run against a live Fiber testnet mesh and LSP node, the script runs registration, a confirmed advance, a Fiber-paid sale, the 60 percent supplier settlement, receipts, and app-held receiving against the live testnet mesh, then prints the hashes.
- **CI** runs on every push to `product` and `main` and on pull requests: frontend build, backend build with the offline suites, and contract build with tests are hard checks. Dependency audit and the live-mesh suites are report-only, so a known finding never trains anyone to ignore CI.

Current counts are stated under Live proof, rerun on the date named there. A suite that cannot run in an environment is reported as not run, never as passed.

## Deployment

The live deployment keeps one home for channel state. The backend, SQLite records, merchant, supplier, hub, and LSP Fiber nodes run on one dedicated server under service supervision, with HTTPS in front and settlement RPCs reachable only on the server itself. The web app is served same-origin in front of it, proxying `/backend` and `/assets`, so the browser never crosses origins to reach records or settlement. The proxy target is deployment configuration, supplied through the `ROVLO_ORIGIN` environment variable in `vercel.json`, never committed to the repository. Backups of the records database and channel state are taken before backend changes, and only the backend restarts for a records-service update, leaving nodes and channels untouched.

To self-host: build the contract, build and start the backend with the configuration above, run the Fiber nodes it points at, build the app with `VITE_ROVLO_BACKEND_URL` naming your backend, and serve the app and API from one origin or set `ROVLO_CORS_ORIGINS` to the exact app origin. Health at `GET /health` answers 200 only when every configured node is reachable, and 503 with per-node detail when the mesh is degraded, so a monitor reading status codes alone still sees the failure.

## Roadmap

Rovlo already settles real supplier credit on Fiber. The roadmap widens who can pay, what unit the debt is counted in, and how a shop finds a supplier, in that order, without dropping the rule that made the live build trustworthy: a step goes live only when its money movement can be proven the same way today's sales are proven, with recipient confirmation and exact amounts. Until then every roadmap item lives in this section only, nothing in this section is shown in the app, and nothing in this section moves money today.

![Rovlo roadmap diagram: live today supplier credit and till QR split, multi-part settlement, hold invoice, liquidity and trust; roadmap keysend payout binding, refund invoice binding, local currency, Cross-Chain Hub, stablecoin payments, trampoline routing, RVD to CKB swap, CKB rate, Bitcoin Lightning](docs/assets/roadmap.png)

| Horizon | Build | Why it strengthens Rovlo | Proof needed before it goes live |
| --- | --- | --- | --- |
| Next | **Keysend payout binding.** Sending returns when each payout binds to an amount owed and a registered supplier key, so a payout cannot go to a key Rovlo cannot prove belongs to the supplier owed | A small payout straight to a supplier node key, with no invoice round trip, once the key and amount are proven | A payout refused when the key or amount does not match an amount owed, and a recorded run with payment hash and exact balance change, with no recipient confirmation claimed |
| Next | **Refund invoice binding.** Shop-node refund sending returns when the refund invoice binds to the customer who paid the sale, so a refund cannot leave the shop node on an unchecked invoice | A full refund that closes the books exactly, from the shop node, to the customer who paid | A refund refused when the invoice does not bind to the paying customer, the original receipt standing, and any settled supplier share never clawed back |
| Next | **Stablecoin payment unit.** Debt and sales move from the RVD testnet stand-in to a steadier unit, while CKB keeps carrying channel capacity and routing fees | A shop's obligation holds its value while it waits, which is the unit supplier credit needs in the real market | A named stablecoin asset on Fiber channels, exact base-unit splits in that asset, and balances that never convert silently between units |
| Next | **Local currency pay.** A customer pays by bank transfer or mobile money, NGN first, then GHS, KES, ZAR, UGX, TZS, XOF, and XAF. A licensed partner confirms and converts at a locked rate, stablecoin credits a hosted Fiber channel, and the normal split settles | Everyday customers pay the way they already pay, with no Rovlo account and no Fiber wallet setup, and the supplier share still settles inside the sale | A licensed conversion partner per corridor, rate and fee shown before paying, refund to source on failure, and routing that starts only after conversion confirms |
| Then | **Swap into CKB capacity.** Moving between the payment unit and CKB channel capacity inside Rovlo | A shop tops up receiving capacity without leaving the app or hunting for an exchange | A quoted or supplier-agreed rate shown before confirming. No rate is guessed, and a sale in CKB stays disabled until that rate exists |
| Then | **Trampoline routing.** A light phone hands route finding to a helper node | Basic phones can pay a till without carrying the full route search, which fits the shops Rovlo serves | Helper fees and privacy tradeoffs stated on the receipt, with the same recipient confirmation as every other payment |
| Then | **Cross-Chain Hub Lightning support.** A customer pays from Bitcoin Lightning and the supplier receives on Fiber | The till accepts a second payment network without the shop running anything new | End-to-end proof across both networks, with failure returning funds to the payer and never marking a sale Paid early |
| Later | **Opt-in supplier directory.** Suppliers who choose to be found appear for shops looking for stock, on top of the live supplier invite code and join link | A new shop with no supplier yet gets a starting point, while credit still begins only after both sides agree terms | Supplier opt-in and verification, no public ranking bought or gamed, and the same agreed-terms step before any advance |
| Later | **Mainnet readiness.** Watchtower proof for every channel, liquidity automation on top of today's monitored rebalancing, and deeper backup resync with the SDK and node side | The same product, hardened for real value: protection proven channel by channel, receiving room restored without waiting on an operator, and recovery that resyncs instead of naming a lagging state | Clean watchtower evidence including the LSP node, automated top-up with alert lines kept, and a restore drill that ends in a verified balance |

## Safeguards by design

These are deliberate choices in the live build, each with its next step named above. They are stated plainly so anyone can see exactly what Rovlo claims, and what it refuses to claim.

- **Testnet unit, clearly labelled.** RVD is a CKB testnet settlement asset for this build. It carries no cash value, no redemption, no reserve, and no mainnet claim, and customers claim trial RVD into their wallet from the landing footer, once per wallet every 24 hours. The safeguard is the label itself: no shop can mistake trial credit for money. The stablecoin unit under Roadmap is the step that replaces it.
- **Trust before credit.** Rovlo connects a supplier and shop who already trade, by supplier invite, because supplier credit without trust is just unsecured lending. The supplier sets the terms and generates one code and join link per shop; the shop reviews and accepts or declines, and no advance opens from an unaccepted invite. An opt-in directory follows only with verification and agreed terms before any advance.
- **Refunds that close the books exactly.** Shop-node refund sending is switched off today until a refund invoice binds to the customer who paid: an app-held sale refunds from the shop's own channel, and a backend-received sale is refunded to the customer in person while the sale stays Paid on record. When sending returns it settles at the full amount, and a partial return runs as a full refund plus a correction both sides confirm, so both records agree to the base unit.
- **Backups that name their state.** Backups are point-in-time, and restoring one taken before a payment round names the lagging state and the recovery paths instead of failing silently. A deeper resync belongs on the SDK and node side, the issue is filed upstream with reproduction evidence, and the restore drill is part of mainnet readiness.
- **Liquidity, with an operator watching.** Receiving shows the shop its own readiness and room to receive. Full network proof, alert lines, and operator monitoring live in this README only, never on a shop or supplier page. A delayed settlement stays visible with its reason, never hidden. Liquidity automation builds on that monitoring.
- **Watchtower tracked until proven.** The built-in watchtower actor runs in all four nodes and its RPC module answers on three of them. The LSP node's enabled RPC list does not include it, and the actor logs chain-lookup errors, so Rovlo reports monitoring as running and claims clean protection only when the evidence covers every channel.
- **Two legs, each confirmed.** The customer payment and the supplier repayment are two separate Fiber payments, each recipient-confirmed with its own hash. Rovlo never claims an atomic split it cannot prove, and the hold invoice is the stated, operator-trusted path closer to conditional release.

## Team

- **Johnson Enyenihi (Jayanng):** platform, Fiber mesh, ledger, and settlement.
- **Adejoke Akinola:** product, app, and design.

## Support

Rovlo is a testnet build with a two-person team, and support runs through the team rather than a public desk. Open a GitHub issue on this repository for platform, Fiber mesh, settlement, product, and app questions. Johnson Enyenihi (Jayanng) covers platform and settlement, and Adejoke Akinola covers product and app. A useful report names the account side (supplier or shop owner), the screen or endpoint, the relationship or sale identifier where one exists, and the payment hash where money moved, so the shared record can answer from evidence. Never send a password, email code, API key secret, webhook secret, wallet seed, or channel backup password in a support message. Rovlo will never ask for one.

## License

MIT
