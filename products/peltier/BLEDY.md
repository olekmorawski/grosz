# Błędy Peltiera znalezione przez Grosza

Stan na 22.12.2026. **Żaden nie jest naprawiony.** Nie publikuj tego pliku, dopóki to się nie zmieni.

„Powtórzony” znaczy: zapisany dzień kończy się tym samym błędem. „Tylko z kodu” znaczy: widać go w kodzie, ale nikt go jeszcze nie odegrał.
Ścieżki do kodu są w repozytoriach Peltiera. Zapisane dni leżą w `dowody/`, odtwarza je:

```sh
node src/cli.ts replay products/peltier/product.ts products/peltier/dowody/<plik>
```

Zmienna omija w kopii błąd 1, który inaczej zatrzymuje całą Solanę. Raport z dłuższego dnia pokazuje kilka różnych błędów naraz. Wszystkie pliki odegrano 22.12.2026.

## Pieniądze stoją albo giną z oczu

**1. Płatność z Solany na inną sieć zatrzymuje całą obsługę Solany.** Program od rozliczeń pada na każdej takiej płatności i po restarcie znów na tej samej, więc stają też wszystkie inne płatności z Solany.
`programs/peltier-svm/src/client.rs` `settle_cctp` zostawia adres PDA jako podpisującego. Powtórzony; po zmianie jednej linii w kopii 80 z 80 płatności przeszło.

**2. Druga albo spóźniona wpłata zostaje na adresie płatności.** Dotyczy wpłat po rozliczeniu i po zwrocie, ale też dwóch wpłat prawie naraz: gdy Peltier zajmie się jedną, drugiej (np. na innej sieci) już nie zauważy. To najczęstszy błąd ze wszystkich. (Wpłata ponad 24 h po wygaśnięciu też zostaje, ale to nie błąd: tak zdecydował właściciel.)
`backend/src/db/mod.rs` `sql_watch_window`. Powtórzony: `spozniona-wplata.json`.

**8. Automatyczny zwrot rusza dopiero po terminie płatności** (około doby, najdłużej 30 dni). Szacowanie gazu nie podaje nadawcy, więc kontrakt odmawia (`RefundLocked`). Przy dwóch płatnościach w jednym przebiegu było ponad 4300 nieudanych prób.
`backend/src/evm_tx.rs` `burner_tx`, `evm_refund.rs`. Powtórzony.

**10. Nadpłata i druga wpłata kodem QR na Solanie zostają na adresie z kodu**, choć dokumentacja obiecuje zwrot.
`backend/src/solana/qr_sweep.rs` `pullable`, `SolanaQrDeposit.tsx:389`. Powtórzony: `solana-qr-nadplata.json`.

**11. Płatność z Solany na EVM na zawsze „w drodze”**, gdy zginie odpowiedź na ostatnią transakcję. Pieniądze dochodzą, ale system o tym nie wie.
`backend/src/solana/cctp.rs`, obsługa „Nonce already used”. Powtórzony: `solana-na-zawsze-w-drodze.json`.

**12. Płatność kodem QR na Solanie porzucona**, gdy serwer padnie w trakcie rozliczania.
`backend/src/solana/planner.rs`, `Done` przy `!open`. Tylko z kodu.

## Sklep albo klient dostaje złą informację

**3. Zapłacone, a pokazane jako nieudane.** Sklep dostaje pieniądze i jednocześnie powiadomienie `payment.failed`. Klient może więc zapłacić drugi raz. Dzieje się tak, gdy serwer padnie między wysłaniem transakcji a zapisaniem jej numeru.
`backend/src/sweeper/executor/settle.rs:191-201`, `recovery.rs:112`. Powtórzony: `zaplacone-a-nieudane.json`.

**14. Prośba o pieniądze opłacona Bitcoinem dalej wygląda na nieopłaconą**, więc można ją zapłacić drugi raz.
`backend/src/api/btc.rs` nie woła `reserve_request`. Powtórzony: `bitcoin-prosba.json`.

## Abonamenty

**15. Abonament pobrany, a sklep wie tylko o „nieudanej próbie”.** Gdy odpowiedź na pobranie zginie, sklep dostaje `subscription.charge_failed`. Przy następnej próbie Peltier odkrywa, że pieniądze doszły, ale nie wysyła `subscription.charged`.
`backend/src/subscriptions/worker.rs:431-445` (`ReconcileAction::Settle` niczego nie wysyła). Powtórzony: `abonament-zle-powiadomienie.json`, widać go też w `abonament-dwa-razy.json`.

**6. Abonament pobrany dwa razy w jednym okresie**, gdy serwer padnie tuż po pobraniu, a klient zgodził się na limit co najmniej 2 razy większy od ceny (tak jak w przykładzie z dokumentacji).
`backend/src/subscriptions/worker.rs`, przerwa przed `mark_charge_submitted`. Powtórzony: `abonament-dwa-razy.json`.

**7. Zaległe pobranie wpada w następny okres**, więc klient płaci wtedy dwa razy z rzędu.
`backend/src/subscriptions/worker.rs`, brak sprawdzenia okresu. Powtórzony: `abonament-zalegly.json`.

## Nie da się zapłacić

**4. Płatność w SOL z podłączonego portfela.** `SolanaWalletPay.tsx:270` podaje `'native'` zamiast adresu tokena. Sprawdzone 22.12.2026 na prawdziwym Jupiterze: na `native` odpowiada błędem 400, na adres `So111…112` normalną wyceną.

**9. Zakupu na adres stealth nie da się zapłacić z Solany.** `backend/src/api/solana/intent.rs:502` pomija adres stealth. Powtórzony: `stealth-z-solany.json`.

**5. Po wdrożeniu Trona nie wstanie całe API.** Sprawdzenie przy starcie pyta zły kontrakt. `backend/src/tron/mod.rs:383-395`. Wprowadzony 22.12 (e3e0ecd).

**13. Prośby o pieniądze nie da się zapłacić z Trona** (najpewniej też Bitcoinem). Podpis wraca bez `0x`. `backend/src/api/sessions/commit.rs`. Wprowadzony 22.12 (9dc68d0), pokazany bez Grosza.

## Słabe punkty, które nie są błędami

- Powiadomienia do sklepu są porzucane po 5 próbach w około 30 s. Dokumentacja to mówi, ale to mało.
- Nadpłata z giełdy wraca na zbiorczy portfel giełdy, a nie na konto klienta.
- x402: ktoś obcy może wyprzedzić płatność i narobić kosztów. Po zgubionej odpowiedzi klient dostaje nowy rachunek.
- Gdy zginie odpowiedź na otwarcie płatności, druga próba z tym samym adresem dostaje „500 internal server error” zamiast informacji, że ta płatność już istnieje (`backend/src/db/sessions.rs:41`). Przyczyna błędów 500 nie trafia też do logów (`error.rs:44`).
- Przy niedopłacie do osoby strona pokazuje „Payment complete”.
