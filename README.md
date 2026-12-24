# Grosz

**Zgadza się co do grosza.**

Grosz to symulator płatności krypto. Uruchamia prawdziwe programy Twojego produktu, a cały świat dookoła udaje: sieci, mosty, giełdy i klientów. W tym czasie psuje różne rzeczy. Na końcu liczy pieniądze: każda kwota ma być u odbiorcy, z powrotem u płacącego albo w opłacie, o której produkt uprzedził.

Nie potrzebuje prawdziwych pieniędzy, testnetów ani kopii blockchaina.

```mermaid
flowchart LR
  K[Klienci] --> P[Twój produkt<br/>prawdziwe programy]
  P <--> B{{Bramka Grosza}}
  B <--> S[Udawane sieci]
  B <--> M[Udawane mosty i usługi]
  A[Kłopoty:<br/>wyłączenia, zgubione odpowiedzi,<br/>zatory, cofnięte bloki] -.-> P
  A -.-> B
  A -.-> S
  S --> X[Księgi:<br/>gdzie jest każdy grosz]
  X --> R[Raport po polsku]
```

## Szybki start

### Czego potrzebujesz

- **Node 22.18 lub nowszy.**
- **Kompilator C** (polecenie `cc`; na macOS daje go `xcode-select --install`). Grosz kompiluje nim mały „zegar symulacji”.
- **anvil** (udawana sieć EVM z pakietu Foundry). Grosz sam pobiera jedną, przypiętą wersję i sprawdza jej sumę kontrolną. Robi to dla macOS na procesorach Apple i dla Linuksa x86_64. Na innym komputerze wskaż własny plik zmienną `GROSZ_ANVIL`.
- **PostgreSQL** tylko wtedy, gdy Twój produkt go używa. Przykładowy sklep go nie potrzebuje. Peltier potrzebuje.

Sprawdzone na macOS (procesor Apple). Wariant dla Linuksa jest napisany, ale nieprzetestowany.

### Pierwsze uruchomienie

W folderze Grosza:

```sh
npm install
node src/cli.ts run examples/shop/product.ts --worlds 1 --payments 20
```

To przykładowy mały sklep, który przyjmuje USDC. Bez żadnych dodatków działa poprawnie.

### Sklep z celowym błędem

Sklep ma wbudowane błędy, które włącza zmienna `BUG`. Ten zatrzymuje nadpłatę u siebie:

```sh
BUG=keeps_surplus node src/cli.ts run examples/shop/product.ts --worlds 1 --payments 20 --seed readme --parallel 1
```

Tak wyglądał prawdziwy wynik (pokazany pierwszy z dwóch problemów):

```
Sklep przykładowy: 1 światów po 20 płatności, 1 naraz (seed readme)
  1/1  readme-1: PROBLEM ×10, 20 płatności, 27 s
  szukam najkrótszej historii: brakuje w „płatność w dwóch częściach”
  szukam najkrótszej historii: brakuje w „zwykła płatność”

# Sklep przykładowy: 10 problemów

Sprawdzono 20 płatności w 1 świecie, z 10 kłopotami po drodze.
Czas w symulacji: 1 h 10 min. Czas na komputerze: 27 s pracy.

## 1. BRAKUJE w „płatność w dwóch częściach” (8 razy)

Brakuje $1.74, a jawne koszty to najwyżej $0.03 (wpłacono $5.02, u odbiorcy $3.28, wróciło $0.00)

Co robił klient:
- 0 s  zamawia za 3.317083 USDC
- 8 s  płaci 1.702644 USDC (Base)
- 18 s  dopłaca 3.317083 USDC (Base)

Żadna awaria nie jest do tego potrzebna.

Powtórz: `grosz replay examples/shop/product.ts runs/readme/blad-1.json`
```

Pozostałe błędy sklepu: `ignore_late`, `forget_on_restart`, `double_payout`, `says_paid`. To, że Grosz je łapie, sprawdza `test/shop.test.ts`.

## Na całą noc

```sh
npm run noc
```

To samo co `node src/cli.ts night products/peltier/product.ts`. Grosz buduje Peltiera z aktualnego kodu, robi krótką próbę i pisze „Możesz iść spać”. Potem puszcza losowe dni aż do 8:00 (inna godzina: `npm run noc -- --until 6:30`).

Rano czeka jeden plik: `runs/noc-<data>-<godzina>/lista.md`. Jest aktualny po każdym dniu, więc nic nie ginie, gdy przerwiesz noc (Ctrl+C) albo komputer padnie. Ma cztery części:

| Część | Co w niej jest |
|---|---|
| Potwierdzone | błąd powtórzył się w osobnej próbie; od tego zaczynaj |
| Niepotwierdzone | zdarzył się, ale nie powtórzył, choć Grosz próbował do trzech razy w różnych dniach |
| Zawiódł Grosz | kłopoty symulatora, nie produktu |
| Znane granice | rzeczy zostawione celowo (pole `known` we wtyczce) |

Ten sam błąd u wielu klientów to jeden wpis z liczbą powtórzeń. Ten sam błąd w różnych scenariuszach może mieć kilka wpisów. Każdy wpis ma historię klienta, najkrótszy znaleziony zestaw kłopotów i polecenie, które go powtarza.

Zostaw komputer podłączony do prądu i z otwartą klapą. Grosz sam nie pozwala mu zasnąć, ale zamkniętej klapy nie powstrzyma. Kodu produktu w tym czasie można używać i go zmieniać, bo Grosz pracuje na kopii. Nie zmieniaj tylko plików samego Grosza.

## Jak czytać raport

| Fragment | Co znaczy |
|---|---|
| `10 problemów` w nagłówku | tyle płatności (lub całych światów) skończyło się źle |
| `BRAKUJE w „…”` | która reguła została złamana i w jakim scenariuszu |
| `(8 razy)` | ten sam rodzaj błędu w tym samym scenariuszu zdarzył się 8 razy; pokazany jest jeden |
| `Co robił klient` | krok po kroku, z czasem liczonym od początku tej płatności |
| `Żadna awaria nie jest do tego potrzebna` | błąd występuje nawet, gdy nic się nie psuje |
| `Kłopoty…` | co się w tym czasie psuło |
| `Powtórz` | polecenie, które odtwarza ten przypadek |
| „usługi, których symulator nie udaje” | produkt pytał o coś spoza symulacji i dostał odmowę |

Gdy coś jest nie tak, program kończy się kodem `1`. Gdy wszystko się zgadza, kodem `0`. Błędne polecenie daje `2`.

Produkt może podać listę błędów, o których już wiadomo (pole `known` we wtyczce). Trafiają wtedy do osobnej części „Znane błędy” i nie dają kodu `1`. Z opcją `--strict` dają.

## Skąd wiadomo, że to błąd produktu, a nie symulatora?

Sam raport to dopiero podejrzenie. Błąd uznajemy za potwierdzony, gdy spełnia trzy warunki:

1. **Widać go w kodzie produktu.** Da się wskazać konkretną linię i powiedzieć, dlaczego robi źle.
2. **Da się go powtórzyć.** Zapisany dzień (`replay`) kończy się tak samo.
3. **Znika po poprawce.** Ten sam dzień po naprawie wychodzi czysto.

Najmocniejszy dowód to mały test w samym produkcie, **bez Grosza**: przed poprawką nie przechodzi, po poprawce przechodzi. Jeśli błędu nie da się tak pokazać, winny może być symulator, który udaje coś inaczej niż w rzeczywistości.

Gdy zawiedzie sam Grosz, raport pisze to wprost: reguła `SYMULATOR`.

## Jak powtórzyć błąd

W raporcie `grosz` oznacza `node src/cli.ts`:

```sh
BUG=keeps_surplus node src/cli.ts replay examples/shop/product.ts runs/readme/blad-1.json
```

Zmienne, których użyłeś przy pierwszym uruchomieniu (tu `BUG`), podaj jeszcze raz. Plik `blad-1.json` to zapisany dzień: klienci i kłopoty. Grosz próbuje go wcześniej skrócić, żeby została sama istota błędu.

Ten sam `--seed` daje te same plany. Programy działają jednak naprawdę, więc drobne czasy mogą się różnić. Błąd zależny od wyścigu może się nie powtórzyć za pierwszym razem.

## Co psuje

| Kłopot | Co się dzieje |
|---|---|
| nagłe wyłączenie programu | program ginie bez sprzątania i po chwili wstaje |
| wyłączenie serwera | wszystkie programy giną zaraz po wysłaniu transakcji, zanim zdążą to zapisać |
| brak odpowiedzi, błąd, bzdury, opóźnienie | dotyczy dowolnej udawanej usługi |
| zgubiona odpowiedź | polecenie się wykonało, ale produkt się o tym nie dowiedział |
| kłopoty sieci | brak nowych bloków, transakcje wiszą w kolejce, cofnięte bloki (bez Solany), a w Bitcoinie także zapchana sieć i transakcje wypadające z kolejki |
| kłopoty usług | most nie obsługuje przelewów, brak poświadczeń lub limitu w Circle, Satora nie przyjmuje zamian albo zwleka, zerwane połączenia z bazą |

Grosz rozpoznaje wysyłanie pieniędzy po nazwie zapytania (np. `sendRawTransaction`, a dla Bitcoina `POST …/tx`). Własne API, które przesuwa pieniądze pod inną nazwą, trzeba dopisać w `src/gateway.ts`.

## Jakie reguły sprawdza

| Reguła | Kiedy się zapala |
|---|---|
| utknęło | na końcu pieniądze leżą po drodze, np. na adresie płatności |
| brakuje | zniknęło więcej, niż wynoszą jawne koszty |
| za dużo | wypłacono więcej, niż wpłacono |
| bez końca | klient zapłacił, a produkt nigdy nie zamknął sprawy |
| nieprawda | produkt mówi „zapłacone”, „zwrócone” lub „nieudane”, a pieniądze mówią co innego |
| za wcześnie | produkt mówi „zapłacone” od ponad minuty, a odbiorca jeszcze nie ma pieniędzy |
| za późno | pieniądze w końcu doszły, ale leżały po drodze za długo (granicę podaje wtyczka) |
| awaria | program sam się wyłączył i nie ma go kto podnieść, albo nie wstał |
| scenariusz | udawany klient nie mógł dokończyć tego, co robił |
| symulator | zawiódł sam symulator, nie produkt |

Kwoty poniżej 1 centa są pomijane jako zaokrąglenia. Stan pieniędzy Grosz czyta prosto z udawanych sieci, a nie z bazy produktu. Wtyczka może dodać własne reguły: Peltier ma np. „webhook” (sklep nie dostał powiadomienia) i „dwa razy” (abonament pobrany podwójnie).

## Sieci i usługi: na ile są prawdziwe

| Co | Jak udawane | Uproszczenia |
|---|---|---|
| **EVM** (np. Ethereum, Base, Polygon, Monad) | prawdziwy węzeł anvil, pusty, w pamięci; bloki wydobywa symulator | tokeny, giełdy i mosty to proste kontrakty zastępcze, nie oryginały |
| **Solana** | prawdziwa maszyna wirtualna (LiteSVM), a interfejs sieciowy napisany w Groszu | tylko to, co potrzebne płatnościom |
| **Tron** | interfejs węzła i TronGrid napisany w Groszu, kod kontraktów wykonuje anvil | energia i niektóre adresy liczone jak na Ethereum |
| **Bitcoin** | lekka sieć w pamięci i część API mempool.space | wydawać można tylko z adresów Taproot |
| **Circle (CCTP)** | poświadczenia przelewów USDC i ich dostarczanie | zachowanie według naszego opisu |
| **Across** (most) | wycena, wypełnienie po drugiej stronie, zwrot, gdy nikt nie obsłuży | stały wzór na opłatę |
| **Uniswap** | wycena i zamiana po cenie z symulacji | dodaje niewielki losowy koszt; między sieciami przenosi tylko USDC |
| **DefiLlama** (ceny) | ceny tokenów ustalone na sztywno | ceny się nie zmieniają |
| **Satora** (zamiana BTC ↔ USDC) | API dostawcy, blokada po stronie EVM, odbiór bitcoinów | zachowanie według naszego opisu |
| **SunSwap** (Tron) | zamiana TRX na USDT i wycena | tylko ta para |
| **Jupiter** (Solana, we wtyczce Peltiera) | program i wycena zastępcza | nie sprawdza wszystkiego, co prawdziwy Jupiter |
| **PostgreSQL** | prawdziwa baza, jednorazowa dla każdego świata | ustawiona na szybkość, nie na trwałość |
| **MongoDB** | prawdziwa baza, jednorazowa dla każdego świata | działa na zwykłym zegarze, jeden węzeł zamiast trzech |

Sieci EVM, Solana, Tron, Bitcoin i usługa Circle mają własne testy w `test/`. Testy sprawdzają wybrane zachowania, nie zgodność z prawdziwą siecią.

Wszystko, co produkt wysyła na zewnątrz, ma przejść przez bramkę Grosza. Zwykłe zapytania HTTP trafiają tam przez ustawienia proxy. Połączenia WebSocket też, jeśli wtyczka poda im adres bramki. HTTPS jest odrzucane, więc adresy usług trzeba w wersji testowej zmienić na `http://`. Program, który ignoruje ustawienia proxy, ominie bramkę, dlatego nie dawaj mu prawdziwych kluczy ani adresów.

## Jak podłączyć swój projekt

Wtyczka to jeden plik. Mówi trzy rzeczy: jak zbudować świat, co robią klienci i ile czasu produkt ma na dokończenie spraw. Poniższy przykład ma jeden scenariusz i jako „produkt” używa serwera przykładowego sklepu. Zapisz go jako `products/mojprojekt/product.ts`.

```ts
import { join } from 'node:path'
import { type Product, type World, freePort } from '../../src/index.ts'
import { EvmChain, type Token, keccak256, privateKeyToAccount, sim } from '../../src/chains/evm.ts'

interface State {
  url: string
  chain: EvmChain
  usdc: Token
}

export default {
  name: 'Mój projekt',
  settleWithin: 3 * 3_600_000,

  async start(world: World): Promise<State> {
    const chain = await EvmChain.start(world, { id: 8453, name: 'Base', maxReorg: 3 })
    const usdc = await chain.token({ symbol: 'USDC', decimals: 6, usd: 1, at: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })
    // the example shop's own hot wallet, used only by one of its planted bugs
    await chain.act(usdc.address, sim.SimToken.abi, 'mint', [privateKeyToAccount(keccak256('0x686f74')).address, 10n ** 15n])
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const env = { RPC_URL: chain.rpc, CHAIN_ID: '8453', USDC: usdc.address, TREASURY: '0x000000000000000000000000000000000000fee5', DB: world.path('shop.db'), PORT: String(port), BUG: process.env.BUG ?? '' }
    const server = join(import.meta.dirname, '../../examples/shop/server.ts')
    const program = (name: string) => ({ name, command: process.execPath, args: ['--no-warnings', server, name], env, restart: true })
    await world.run({ ...program('api'), ready: async () => (await fetch(`${url}/orders/x`)).status === 404 })
    await world.run(program('worker'))
    return { url, chain, usdc }
  },

  scenarios: [
    {
      name: 'zwykła płatność',
      weight: 1,
      plan: (rng) => ({ amount: rng.amount(1e6, 5e9) }),
      async play(c, { amount }, world, { url, chain, usdc }) {
        const [payer, back, merchant] = [0, 1, 2].map(() => privateKeyToAccount(c.rng.hex(32)))
        const ask = async (path: string, body?: object): Promise<any> => {
          for (;;) {
            const r = await fetch(url + path, body ? { method: 'POST', body: JSON.stringify(body) } : {}).catch(() => undefined)
            if (r?.ok) return r.json()
            await world.clock.sleep(5_000) // the program is down: the customer tries again
          }
        }
        const { address } = await ask('/orders', { id: c.id, amount: String(amount), payTo: merchant.address, refundTo: back.address })

        c.track('payer', chain.account('portfel płacącego', payer.address))
        c.track('payer', chain.account('adres zwrotu', back.address))
        c.track('recipient', chain.account('sprzedawca', merchant.address))
        c.track('transit', chain.account('adres płatności', address))
        c.mayCost = (amount / 1e6) * 0.01 // the shop's disclosed 1% fee
        c.due = (amount / 1e6) * 0.99
        c.claim = async () => {
          const { status } = await ask(`/orders/${c.id}`)
          return status === 'paid' ? 'paid' : status === 'returned' ? 'returned' : status === 'expired' ? 'failed' : 'open'
        }

        await chain.give(usdc, payer.address, BigInt(amount))
        await chain.landed(await chain.pay(payer, usdc, address, BigInt(amount)))
        c.paid(usdc, BigInt(amount))
      },
    },
  ],
} satisfies Product<State>
```

```sh
node src/cli.ts run products/mojprojekt/product.ts --worlds 1 --payments 5 --seed s1 --parallel 1
```

Krok po kroku:

1. **`start`** buduje świat: sieć, token, porty. Potem `world.run` włącza Twoje programy. Grosz może je w każdej chwili wyłączyć. `restart: true` znaczy, że ktoś je potem podnosi.
2. **`ready`** mówi, kiedy program już odpowiada.
3. **`plan`** losuje tylko dane (kwoty, pauzy) jako zwykły JSON. Dzięki temu dzień można zapisać i powtórzyć.
4. **`play`** to zachowanie jednego klienta.
5. **`c.track`** wskazuje, gdzie mogą być pieniądze: `payer` (płacący), `recipient` (odbiorca), `transit` (po drodze, na końcu ma być pusto), `fee` (opłata na koncie tej jednej płatności).
6. **`c.mayCost`** to największy dozwolony koszt w dolarach. **`c.due`** to tyle, ile odbiorca ma dostać, gdy produkt mówi „zapłacone”.
7. **`c.claim`** pyta produkt o jego zdanie. **`c.paid`** wołaj dopiero, gdy płatność jest w sieci.
8. **`settleWithin`** to czas (w symulacji) po ostatnim zdarzeniu, w którym wszystko musi się zakończyć.

Ważne o czasie: w scenariuszach czekaj przez `world.clock.sleep`, a godzinę odczytuj przez `world.clock.now()`. Programy produktu dostają czas symulacji same.

Inne usługi podstawiasz tak: `world.gateway.route('nazwa.hosta', (q) => ({ body: { ok: true } }))`.

## Wszystkie opcje

```
node src/cli.ts run <produkt.ts>
node src/cli.ts night <produkt.ts>
node src/cli.ts replay <produkt.ts> <plan.json>
node src/cli.ts clean
node src/cli.ts --help
```

| Opcja | Domyślnie | Co robi |
|---|---|---|
| `--worlds` | 8 | ile osobnych światów |
| `--payments` | 60 | ile płatności w każdym |
| `--trouble` | 1 | 0 = nic się nie psuje, 1 = zwykłe kłopoty, 2 = fatalny dzień |
| `--only <tekst>` | wszystkie | tylko scenariusze z tym tekstem w nazwie |
| `--seed <tekst>` | z aktualnego czasu | ten sam tekst = te same dni |
| `--parallel` | zależy od komputera | ile światów naraz |
| `--no-shorten` | | nie szukaj najkrótszej historii błędu |
| `--keep` | | zostaw wszystkie logi |
| `--strict` | | znane błędy też dają kod wyjścia `1` |
| `--until <godzina>` | `8:00` | tylko `night`: do kiedy puszczać dni |
| `--out <folder>` | `runs` | gdzie zapisywać przebiegi |
| `-h`, `--help` | | pomoc |

Zmienne środowiskowe: `GROSZ_CACHE` (inny folder na rzeczy zbudowane), `GROSZ_ANVIL` (własny anvil), `GROSZ_PG_BIN` (folder z programami PostgreSQL).

Testy i sprawdzenie typów: `npm test`, `npm run typecheck`. Po zmianie kontraktów w `contracts/`: `npm run contracts` (potrzebny `forge`).

## Gdzie leżą pliki

- `.cache/`: pobrany anvil, skompilowany zegar, pusta baza wzorcowa, budowy produktów.
- `runs/`: przebiegi. Po czystym przebiegu nic w nim nie zostaje. Po błędzie zostają: `raport.md`, `blad-N.json` i logi świata z błędem.
- `replay` zostawia swój folder `runs/replay-…`, także gdy nic nie znalazł.
- `node src/cli.ts clean` usuwa oba foldery (`.cache` i `runs`, albo te wskazane przez `GROSZ_CACHE` i `--out`).

**Czego Grosz nigdy nie pobiera:** historii ani stanu żadnego blockchaina i nie stawia prawdziwych węzłów. Sieci startują puste, w pamięci. Pobierane są tylko narzędzia: paczki npm, anvil, a przy budowaniu dużych produktów to, czego potrzebują ich kompilatory.

## Ile błędów Grosz znajduje sam

Sprawdziliśmy to na Peltierze 22.12.2026: do kopii wkładaliśmy po jednym celowym błędzie i puszczaliśmy zwykłe losowe dni z awariami (zwykle 80 płatności). **Grosz sam złapał 5 z 8.**

| Celowy błąd | Złapany? |
|---|---|
| nadwyżka na Tronie nie wraca do płacącego | tak |
| zwrot trafia do kasy Peltiera zamiast do klienta | tak |
| powiadomienie podaje zamówioną kwotę zamiast otrzymanej | tak |
| prowizja pobrana dwa razy | tak |
| pieniądze odrzucone przez most nie są zwracane | tak |
| druga wpłata po odrzuceniu pierwszej przez most ginie | **nie** |
| wcześniejsza wpłata zapomniana po zmianie tokena | **nie** |
| rozliczenie wysłane drugi raz, zanim pierwsze doszło | **nie** |

Trzy przeoczone wymagają rzadkiego zbiegu zdarzeń, który w tylu losowych płatnościach się nie trafił. Więcej płatności zwiększa szansę. Pewność daje dopiero scenariusz napisany pod konkretny przypadek.

## Uczciwie o granicach

- Udawane usługi zachowują się tak, jak je opisaliśmy, a nie tak, jak zachowują się naprawdę.
- Czysty przebieg **nie dowodzi**, że błędów nie ma. Grosz sprawdza tylko te historie, które ktoś napisał, w losowych układach.
- Grosz **nie zastępuje audytu** bezpieczeństwa ani testów na prawdziwych sieciach.
- Błędy zależne od wyścigu mogą się nie powtórzyć przy pierwszym `replay`.
- Tron i Bitcoin są uproszczone.
- Wariant zegara dla Linuksa nie jest przetestowany. Programy, które czytają zegar z pominięciem biblioteki systemowej (np. Go na Linuksie), w ogóle go nie widzą.

## Peltier: pierwszy podłączony produkt

Peltier to system płatności krypto, w którym pieniędzy nie trzyma pośrednik. Jego wtyczka leży w `products/peltier/`. Buduje Peltiera z **kopii** jego trzech repozytoriów i niczego w oryginałach nie zmienia. W kopii podmienia tylko to, czego symulacja wymaga (np. klucze i adresy usług).

Potrzebne dodatkowo: repozytoria obok Grosza w `../peltier` (albo `PELTIER_DIR`) z zainstalowanymi zależnościami, `forge`, `cargo`, PostgreSQL. Część Solana potrzebuje narzędzi Solany (`cargo-build-sbf`), część Tron kompilatora `solc-tron` z repozytorium kontraktów. Pierwsza budowa trwa kilka minut.

```sh
node src/cli.ts run products/peltier/product.ts --worlds 1 --payments 10
```

**Co jest odgrywane**

| Ścieżka | Skąd płaci klient |
|---|---|
| **Flow A**: zakup w sklepie | EVM, Solana, Tron, Hyperliquid, Bitcoin |
| **Flow B**: prośba o pieniądze | EVM, Solana, Tron, Hyperliquid, Bitcoin |
| **Flow C**: link i zwykły przelew do osoby | EVM, Solana, Tron, także z sieci do sieci (między sieciami tylko USDC) |
| **Flow D**: zakup na adres stealth | EVM, Solana, Tron, Hyperliquid, Bitcoin |
| **Flow E**: prośba na adres stealth | EVM, Solana, Tron, Hyperliquid, Bitcoin |
| wpłata z giełdy, portfel, linki płatnicze | EVM |
| abonamenty i x402 | EVM |

Pieniądze kończą na sieciach EVM, HyperEVM (tylko odbiera), Solanie albo Tronie. Każdego dnia działa pięć sieci EVM: Base, Arbitrum, HyperEVM i dwie z pozostałych czterech. Wtyczka zna pełną listę 86 tras „skąd → dokąd”, a lista błędów z trybu nocnego pokazuje w części „Trasy”, których nikt nie sprawdził. Scenariusze z „trasa:” w nazwie odgrywają same rzadkie kierunki:

```sh
node src/cli.ts night products/peltier/product.ts --only trasa: --until 15:00
```

W każdej ścieżce klienci płacą też za mało, za dużo, dwa razy, w częściach, za późno i nie tym tokenem. Nieodegrane: nadpłata z Hyperliquid wracająca przez Circle, linki płatnicze płacone Bitcoinem, stealth na Solanie płacony z Trona lub Hyperliquid, Flow C z inteligentnego portfela.

Na całą noc wystarczy `npm run noc` (opis w „Na całą noc”). **Nie publikuj list błędów, dopóki poprawki nie są wdrożone.**

- `PELTIER_PARTS` wybiera części: `more`, `recurring`, `circle`, `solana`, `tron`, `bitcoin`, `flows`. Bez zmiennej działają wszystkie. Pusta wartość to sam rdzeń EVM. Każdy wybór ma osobną budowę.

```sh
PELTIER_PARTS=solana,tron node src/cli.ts run products/peltier/product.ts --worlds 1 --payments 10
```

- `PELTIER_REFS` buduje starsze wersje, np. żeby odtworzyć naprawiony już błąd: `PELTIER_REFS=backend=<commit>,contracts=<commit>,web=<commit>`.
- `PELTIER_PATCH=<plik.patch>` wkłada do kopii jeden celowy błąd (gotowe są w `products/peltier/old-bugs/`). Tak sprawdzamy, czy Grosz go sam znajdzie.
- `GROSZ_KEEP_BUILD=1` zostawia pliki kompilatora (około 2 GB na każdy wybór części), żeby kolejna budowa była szybsza.
- `PELTIER_LOG=peltier=debug` daje dokładniejsze logi.

## TicketConnect: drugi podłączony produkt

TicketConnect sprzedaje bilety. Wtyczka w `products/ticketconnect/` sprawdza płatności USDC na Base oraz karty i BLIK: prawdziwy backend z **kopii** repozytorium, prawdziwy kontrakt biletów i jednorazowa baza MongoDB. Stripe jest udawany (`stripe.ts`) i żyje tylko w tej wtyczce; prawdziwy nigdy nie jest pytany.

Potrzebne dodatkowo: repozytorium w `../TicketConnect/TicketConnect` (albo `TICKETCONNECT_DIR`) z zainstalowanymi zależnościami, `bun`, `forge`, `mongod`.

```sh
node src/cli.ts run products/ticketconnect/product.ts --worlds 2 --payments 20
```

Odgrywane:

- **USDC:** zakup dokładnie tak, jak robi to aplikacja, i zakup „do skutku”, zła kwota, płatność po czasie, zamknięta aplikacja, ostatnie bilety, kod rabatowy, zmiana ceny, zwrot, odwołany koncert, odsprzedaż, sprzedaż przez partnera (`/v1`) i wypłata dla organizatora.
- **Karta i BLIK** (`karta:`): zwykły zakup, spóźnione lub zgubione powiadomienie Stripe, zamknięta aplikacja, zwrot, odwołany koncert, odsprzedaż, wypłata.
- **Miejsca numerowane** (`miejsca:`), **poczekalnia** (`poczekalnia:`) i **limit na osobę** (`limit:`).
- **Pieniądze trzymane w kontrakcie** (`kontrakt:`): wypłata po terminie, zwroty, dopłata z odsprzedaży.

Jedną grupę wybiera `--only`, np. `--only miejsca`.

Nieodegrane: dopłata do lepszego biletu, sprzedaż na bramce (POS), PayPal i ekrany aplikacji.

- `TICKETCONNECT_REF=<commit>` uruchamia starszą wersję backendu.
