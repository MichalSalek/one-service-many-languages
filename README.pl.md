# one-service-many-languages

[English](README.md) | **Polski**

> Ta sama usługa napisana w TypeScripcie i w Go, zestaw testów, który nie potrafi ich odróżnić, i pomiary tego, ile kosztuje różnica.

"Język programowania to szczegół implementacji" łatwo powiedzieć. Tutaj sprawdzam to w praktyce: w działającym systemie, w trakcie obsługi ruchu, jedna usługa zostaje zastąpiona tą samą usługą w innym języku, a reszta systemu nie może tego zauważyć.

Chodzi o usługę magazynową z projektu [ecommerce-order-platform](https://github.com/MichalSalek/ecommerce-order-platform). Decyduje ona, czy dla zamówienia starczy towaru. Brzmi to niepozornie, ale jest w tym wszystko, przez co przepisywanie usług bywa ryzykowne: wiadomości z Kafki, które przychodzą dwa razy, kupujący, którzy ścigają się o ostatnie sztuki, baza danych, która znika, i inne usługi, które oczekują każdego zdarzenia w dokładnie jednej postaci.

```mermaid
flowchart LR
    O[usługa zamówień<br/>TypeScript] --> A[[orders.events.v1]]
    A --> T[magazyn<br/>TypeScript]
    A --> G[magazyn<br/>Go]
    T & G --> DB[(wspólny PostgreSQL)]
    T & G --> B[[inventory.events.v1]]
    B --> O
    B --> P[usługa płatności<br/>TypeScript]
```

| Wersja     | Technologie                            | Kod                                                                                                                                                                                                            |
| ---------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | Node.js 24, NestJS, Prisma, librdkafka | [apps/inventory](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/apps/inventory) i [pakiety](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/packages), z których korzysta |
| Go         | Go 1.27, net/http, pgx, franz-go       | [inventory-service-go](https://github.com/MichalSalek/inventory-service-go)                                                                                                                                    |

## Jak sprawdzam, czy obie wersje działają tak samo

1. [spec/behaviour.md](spec/behaviour.md) opisuje zwykłymi zdaniami, co robi usługa. Nie ma tam nazwy żadnego języka.
2. [conformance/service.test.ts](conformance/service.test.ts) ma test do każdego zdania o pojedynczej instancji. Uruchamia kontener i rozmawia z nim przez HTTP, Kafkę i SQL, więc nic nie wie o kodzie w środku.
3. [conformance/agreement.test.ts](conformance/agreement.test.ts) nie korzysta z listy przypadków. Losowo psuje 4000 poprawnych wiadomości, daje te same obu wersjom i porównuje, które z nich zostały przyjęte.
4. [conformance/mixed.test.ts](conformance/mixed.test.ts) uruchamia po jednej instancji każdej wersji **w tej samej grupie konsumentów i na tej samej bazie**, sprzedaje 300 sztuk sześciuset kupującym, a potem wymienia obie instancje po kolei, podczas gdy zamówienia wciąż napływają. Każde zamówienie i tak dostaje dokładnie jedną odpowiedź.

Ostatni krok pokazuje, jak wygląda stopniowe przepisywanie usługi w praktyce. Każda z dwóch usług może działać poprawnie, a mimo to nie potrafić pracować razem z drugą.

Tę samą wymianę przeprowadziłem też na Kubernetesie, w całej platformie. Rolling update zastąpił usługę w TypeScripcie wersją w Go, podczas gdy klienci złożyli 315 zamówień, a kolejny przywrócił oryginał podczas następnych 343. Każde zamówienie zostało potwierdzone i opłacone dokładnie raz, a stan magazynu zmniejszył się dokładnie o tyle sztuk ([surowy wynik](results/2026-12-23-cluster.json)).

## Co poszłoby nie tak

Samo przepisanie kodu wymagało mniej pracy niż ustalenie, co oryginał gwarantował, choć nigdzie tego nie zapisano. Każdą z poniższych różnic łatwo przeoczyć w code review, a każda psuje działający system:

| Różnica                                                                                                 | Co by się stało                                                                                 |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Starszy pakiet `encoding/json` w Go nie rozróżnia wielkości liter w nazwach pól, a JavaScript rozróżnia | Jedna usługa przyjmuje wiadomość, którą druga odrzuca                                           |
| JavaScript uznaje `1.0` i `1e3` za liczby całkowite, a pole typu całkowitego w Go ich nie przyjmuje     | Poprawne zamówienia trafiają na dead-letter topic                                               |
| Parser w Go przyjmuje UUID w nawiasach klamrowych albo bez myślników, a Zod go odrzuca                  | W odpowiedziach są identyfikatory, które inne usługi odrzucają                                  |
| Oba klienty Kafki domyślnie inaczej dzielą partycje między instancje                                    | Nowa instancja w ogóle nie dołączy do grupy starej                                              |
| `localeCompare` i porównanie bajtów inaczej ustawiają `a_b` i `a-b`                                     | Dwie instancje blokują te same dwa produkty w odwrotnej kolejności i czekają na siebie nawzajem |
| Klient Kafki w Node czyta nowe wiadomości tylko wtedy, gdy żadna partycja nie jest zajęta               | Ponawianie wewnątrz handlera, nieszkodliwe w Go, w Node zatrzymuje wszystkie partycje           |

Różnica z `localeCompare` była błędem oryginału. Z wersją sprzed [poprawki](https://github.com/MichalSalek/ecommerce-order-platform/commit/989f5a3) test 6.2 wykazuje od 9 do 66 deadlocków, zależnie od uruchomienia, a obsługa zamówień trwa nawet minutę. Teraz nie ma ani jednego, a zamówienia są gotowe po kilku sekundach. (Żeby to zobaczyć, wpisz `eb626f6` jako commit wersji w TypeScripcie w [implementations.json](implementations.json).) Od kolejności blokad zależy współpraca instancji, więc nie może ona zależeć od ustawień językowych.

Losowo zepsute wiadomości pokazały to, czego zabrakło na liście przypadków: pole podane dwa razy, w którym Go oceniało pierwszą wartość, choć liczy się tylko ostatnia, oraz limit długości, który liczyłem w złej jednostce. Po poprawkach obie wersje zgadzają się co do wszystkich 16 000 wiadomości z czterech uruchomień.

## Co się nie zmienia

Projekt rozwiązania nie zależy od języka, więc drugą wersję mogłem oprzeć na tych samych decyzjach:

| Decyzja                                                                                                                | TypeScript                                                                                                              | Go                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Jeden warunkowy `UPDATE` na produkt, wszystko w jednej transakcji                                                      | [reservations.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/apps/inventory/src/reservations.ts) | [reservation.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/reservation/reservation.go) |
| Wiadomość jest zapamiętana w tej samej transakcji co jej skutek (inbox)                                                | [inbox.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/inbox.ts)           | [outbox.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/outbox.go)                |
| Zdarzenie zapisuje się razem ze zmianą, a wychodzi później, w kolejności (outbox)                                      | [relay.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/relay.ts)              | [relay.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/relay.go)                  |
| W czasie awarii usługa czeka, a wiadomość, której nie da się przetworzyć, trafia na dead-letter topic                  | [transient.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/transient.ts)   | [postgres.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/postgres/postgres.go)          |
| Przy zatrzymaniu usługa przestaje pobierać wiadomości, kończy rozpoczęte, wysyła zdarzenia i dopiero wtedy się wyłącza | [runtime.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/runtime.ts)          | [service.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/service/service.go)             |

## Co zmienia język

**Czekanie.** W Go każda partycja ma własną gorutynę i wiadomość, której nie udało się przetworzyć, po prostu w niej czeka. Node ma jeden wątek i klienta Kafki z własnymi zasadami, więc to samo czekanie trzeba rozpisać: wstrzymaj partycję, rzuć błąd, pozwól klientowi cofnąć się do wiadomości, wznów po czasie. Działa to tak samo, ale trudniej się przekonać, że działa dobrze.

**Sprawdzanie danych.** Zod opisuje zdarzenie w kilku linijkach, a TypeScript wyprowadza z tego typ. W Go najpierw jest typ, a zasady są kodem, dłuższym i bardziej dosłownym. Żaden kompilator nie widzi tego, co przychodzi z Kafki.

**Zależności.** Usługa w Go to jeden plik o rozmiarze 25 MB na prawie pustym obrazie, z 39 modułami w środku. Wersja w TypeScripcie potrzebuje Node.js i około 170 pakietów, ale Nest i Prisma dały jej też stronę Swagger, zapytania SQL w śladach i narzędzie do schematu bazy, z których wersja w Go zrezygnowała.

## Ile to kosztuje

<!-- results -->

![Przepustowość, czas procesora i pamięć](results/chart.pl.svg)

|                                                   |              TypeScript |                      Go |
| ------------------------------------------------- | ----------------------: | ----------------------: |
| Zamówienia na sekundę, 1 procesor                 |       **445** (411-463) |    **1590** (1569-1600) |
| Zamówienia na sekundę, ćwierć procesora           |       **120** (117-126) |       **398** (393-405) |
| Czas procesora na jedno zamówienie                | **1,86 ms** (1,83-1,93) | **0,62 ms** (0,62-0,62) |
| Odpowiedź na zamówienie przy 200/s, mediana       |       **17 ms** (17-17) |       **53 ms** (53-54) |
| Odpowiedź na zamówienie przy 200/s, 99. percentyl |       **56 ms** (32-82) |    **104 ms** (104-104) |
| Czas procesora na zamówienie przy 200/s           | **2,83 ms** (2,82-2,88) | **1,16 ms** (1,15-1,19) |
| GET /stock przy 1000/s, mediana                   |    **1,1 ms** (1,1-1,2) |    **1,2 ms** (1,2-1,2) |
| GET /stock przy 1000/s, 99. percentyl             |    **2,5 ms** (2,5-4,1) |    **1,9 ms** (1,9-1,9) |
| Czas procesora na jedno GET                       | **0,42 ms** (0,42-0,46) | **0,28 ms** (0,28-0,29) |
| Najwięcej pamięci pod obciążeniem                 |    **117 MB** (116-119) |       **24 MB** (24-25) |
| Pamięć w spoczynku                                |       **81 MB** (81-81) |          **5 MB** (5-5) |
| Od startu do pierwszej odpowiedzi                 | **1598 ms** (1551-1604) |    **305 ms** (299-322) |
| Rozmiar obrazu                                    |                  567 MB |                   40 MB |

Mediana z 5 przebiegów, w nawiasie najniższy i najwyższy wynik. AMD Ryzen 9 5950X 16-Core Processor, 2026-12-23, surowe dane w [results/2026-12-23-1433.json](results/2026-12-23-1433.json).

<!-- /results -->

Jak to czytać:

- **Odpowiedzi są takie same, ale koszt jest inny.** Usługa w Go wykonuje tę samą pracę, zużywając około jednej trzeciej czasu procesora i ułamek pamięci. Dopóki obie nadążają, nikt z zewnątrz nie widzi różnicy. Przy pełnym obciążeniu widać ją zarówno na całym procesorze, jak i na jego ćwierci, co w klastrach jest częstym ustawieniem. Od tego zależy wtedy liczba instancji, za które się płaci.
- **To porównanie dwóch zestawów narzędzi, a nie samych języków.** Usługa w TypeScripcie używa frameworka i ORM, a usługa w Go nie. Wersja w czystym Node.js byłaby gdzieś pomiędzy.

## Co zmienił pomiar

W pierwszym pomiarze szybsza usługa odpowiadała później. Przy 200 zamówieniach na sekundę połowa jej odpowiedzi zajmowała ponad 50 ms, trzy razy dłużej niż w wersji w TypeScripcie.

Obie wersje zapisują zdarzenie w tabeli i dopiero stamtąd je wysyłają, a do tabeli zaglądały co 100 ms. Usługa w TypeScripcie miała tyle pracy, że prawie zawsze coś tam znajdowała, więc rzadko czekała. Usługa w Go kończyła wcześniej, zastawała pustą tabelę i czekała, podczas gdy przychodziło kolejne zdarzenie. Zmiana języka tego nie poprawi, bo ta przerwa wynikała z architektury.

Teraz usługa zagląda do tabeli zaraz po zatwierdzeniu zdarzenia, a przerwa została tylko dla zdarzeń, które zostawił inny proces. Zmiana jest taka sama w [obu](https://github.com/MichalSalek/ecommerce-order-platform/commit/d253966) [wersjach](https://github.com/MichalSalek/inventory-service-go/commit/6ea9fe5):

<!-- relay -->

<!-- /relay -->

Język był więc szczegółem dla wszystkich, którzy korzystają z usługi, i prawdziwym wyborem dla tego, kto ją utrzymuje i za nią płaci.

## Uruchomienie

Potrzebne są Docker i Node.js 24. Do pomiarów potrzebne są jeszcze Go 1.27, w którym napisany jest generator ruchu, oraz Linux i 16 wątków procesora.

```bash
npm ci
npm run images           # buduje każdą wersję z commita podanego w implementations.json
npm run conformance      # każda wersja osobno, potem każda para
npm run bench            # około 45 minut na nieobciążonym komputerze
npm run report           # wpisuje najnowsze wyniki do plików README
```

`npm run images -- --local` bierze kod z folderów obok tego repozytorium zamiast z GitHuba.

**Aby dodać język**, napisz usługę, dopisz ją do [implementations.json](implementations.json) i uruchom te same polecenia. Nic więcej w tym repozytorium nie trzeba zmieniać.

## Ograniczenia

- Jeden komputer, jeden PostgreSQL, jeden broker Kafki, wszystko w kontenerach. Liczby porównują wersje między sobą i nic nie mówią o systemie produkcyjnym.
- Każda część ma własne rdzenie procesora: dwa wątki dla usługi, z limitem jednego procesora albo jego ćwierci, a reszta dla bazy, brokera i generatora ruchu.
- Pomiar zaczyna się tylko na nieobciążonym komputerze i jest powtarzany, jeśli pod koniec komputer był zajęty czymś innym. Krótkie obciążenie w środku pomiaru może jednak wpłynąć na wynik, dlatego obok mediany podaję wynik najniższy i najwyższy.
- Obie wersje napisali agenci kodujący według moich wymagań. To, czy obie wersje zachowują się tak samo, sprawdzają testy z katalogu [conformance](conformance).

## Licencja

MIT
