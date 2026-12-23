# one-service-many-languages

[English](README.md) | **Polski**

> Ta sama usługa napisana w TypeScripcie i w Go, zestaw testów, który nie potrafi ich odróżnić, i pomiary tego, ile kosztuje różnica.

"Język programowania to szczegół implementacji" łatwo powiedzieć. Tutaj sprawdzam to w praktyce: w działającym systemie, podczas gdy zamówienia wciąż napływają, jedna usługa zostaje zastąpiona tą samą usługą w innym języku, a reszta systemu nie może tego zauważyć.

**Co wyszło:** obie wersje przechodzą te same testy i mogą się zastępować w trakcie pracy. Wersja w Go obsługuje około 3,5 raza więcej zamówień na sekundę, zużywa jedną trzecią czasu procesora na zamówienie i jedną piątą pamięci. Architektura obu wersji jest taka sama.

Chodzi o usługę magazynową z projektu [ecommerce-order-platform](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/README.pl.md), czyli backendu sklepu internetowego. Decyduje ona, czy dla zamówienia wystarczy towaru. Brzmi to niepozornie, ale jest w tym wszystko, przez co przepisywanie usług bywa ryzykowne: wiadomości, które przychodzą dwa razy, kupujący, którzy ścigają się o ostatnie sztuki, baza danych, która przestaje odpowiadać, i inne usługi, które oczekują każdego zdarzenia w dokładnie jednej postaci.

| Wersja     | Technologie                            | Kod                                                                                                                                                                                                            |
| ---------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | Node.js 24, NestJS, Prisma, librdkafka | [apps/inventory](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/apps/inventory) i [pakiety](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/packages), z których korzysta |
| Go         | Go 1.27, net/http, pgx, franz-go       | [inventory-service-go](https://github.com/MichalSalek/inventory-service-go/blob/main/README.pl.md)                                                                                                             |

Obie wersje napisali agenci kodujący według moich wymagań. To projekt do portfolio, nieużywany na produkcji.

## Ile to kosztuje

<!-- results -->

![Przepustowość, czas procesora i pamięć](results/chart.pl.svg)

|                                                                      |              TypeScript |                      Go |
| -------------------------------------------------------------------- | ----------------------: | ----------------------: |
| Zamówienia na sekundę, 1 procesor                                    |       **445** (411-463) |    **1590** (1569-1600) |
| Zamówienia na sekundę, ćwierć procesora                              |       **120** (117-126) |       **398** (393-405) |
| Czas procesora na zamówienie przy pełnym obciążeniu                  | **1,86 ms** (1,83-1,93) | **0,62 ms** (0,62-0,62) |
| Czas odpowiedzi na zamówienie przy 200 zamówieniach/s, mediana       |       **17 ms** (17-17) |       **53 ms** (53-54) |
| Czas odpowiedzi na zamówienie przy 200 zamówieniach/s, 99. percentyl |       **56 ms** (32-82) |    **104 ms** (104-104) |
| Czas procesora na zamówienie przy 200 zamówieniach/s                 | **2,83 ms** (2,82-2,88) | **1,16 ms** (1,15-1,19) |
| Czas odpowiedzi na GET /stock przy 1000 zapytań/s, mediana           |    **1,1 ms** (1,1-1,2) |    **1,2 ms** (1,2-1,2) |
| Czas odpowiedzi na GET /stock przy 1000 zapytań/s, 99. percentyl     |    **2,5 ms** (2,5-4,1) |    **1,9 ms** (1,9-1,9) |
| Czas procesora na jedno zapytanie GET                                | **0,42 ms** (0,42-0,46) | **0,28 ms** (0,28-0,29) |
| Najwięcej pamięci pod obciążeniem                                    |   **117 MiB** (116-119) |      **24 MiB** (24-25) |
| Pamięć w spoczynku                                                   |      **81 MiB** (81-81) |         **5 MiB** (5-5) |
| Czas od docker start do pierwszej odpowiedzi                         | **1598 ms** (1551-1604) |    **305 ms** (299-322) |
| Rozmiar obrazu                                                       |                  444 MB |                   31 MB |

Mediana z 5 przebiegów, w nawiasie najniższy i najwyższy wynik. AMD Ryzen 9 5950X 16-Core Processor, 2026-12-23, surowe dane w [results/2026-12-23-1433.json](results/2026-12-23-1433.json).

<!-- /results -->

- **Dopóki obie wersje nadążają, dla użytkowników wybór niewiele zmienia.** Różnica pojawia się, gdy usługa dochodzi do limitu procesora, zarówno przy jednym procesorze, jak i przy jego ćwierci, co w klastrach jest częstym ustawieniem. Od niej zależy wtedy, za ile instancji się płaci.
- **To porównanie dwóch zestawów narzędzi, a nie samych języków.** Usługa w TypeScripcie używa frameworka i ORM, a usługa w Go nie.

## Co zmienił pomiar

W pierwszym pomiarze szybsza usługa miała dłuższy czas odpowiedzi. Przy 200 zamówieniach na sekundę połowa jej odpowiedzi zajmowała ponad 50 ms, trzy razy dłużej niż w wersji w TypeScripcie.

Obie wersje zapisują zdarzenie w tabeli razem ze zmianą stanu magazynu i dopiero stamtąd je wysyłają. Obie zaglądały do tej tabeli co 100 ms. Usługa w TypeScripcie miała tyle pracy, że prawie zawsze coś tam znajdowała, więc rzadko czekała. Usługa w Go kończyła wcześniej, zastawała pustą tabelę i czekała, chociaż kolejne zdarzenie było już w drodze. Zmiana języka tego nie poprawi, bo ta przerwa wynikała z architektury.

Teraz usługa zagląda do tabeli zaraz po zatwierdzeniu zdarzenia. Przerwa została tylko dla zdarzeń, które zostawił inny proces. [Obie](https://github.com/MichalSalek/ecommerce-order-platform/commit/d253966) [wersje](https://github.com/MichalSalek/inventory-service-go/commit/6ea9fe5) dostały tę samą zmianę. Przy 200 zamówieniach na sekundę, przed nią i po niej:

<!-- relay -->

Pomiar po tej zmianie dopiero powstaje.

<!-- /relay -->

## Jak sprawdzam, czy obie wersje działają tak samo

1. **Opis bez języka.** [spec/behaviour.md](spec/behaviour.md) mówi zwykłymi zdaniami, co robi usługa.
2. **Jeden zestaw testów dla każdej wersji.** [service.test.ts](conformance/service.test.ts) ma test do każdego zdania o pojedynczej instancji. Uruchamia kontener i rozmawia z nim przez HTTP, Kafkę i SQL, więc nic nie wie o kodzie w środku.
3. **Zepsute wiadomości.** [agreement.test.ts](conformance/agreement.test.ts) losowo psuje 4000 poprawnych wiadomości, daje te same obu wersjom i porównuje, które z nich zostały przyjęte.
4. **Obie naraz.** [mixed.test.ts](conformance/mixed.test.ts) uruchamia po jednej instancji każdej wersji na tej samej bazie i w tej samej grupie konsumentów, więc każde zamówienie trafia do jednej z nich. Sprzedają 300 sztuk sześciuset kupującym, a potem jedna zastępuje drugą, podczas gdy zamówienia wciąż napływają. Każde zamówienie dostaje dokładnie jedną odpowiedź.

```mermaid
flowchart LR
    O[usługa zamówień<br/>TypeScript] --> A[[orders.events.v1]]
    A -->|część zamówień| T[magazyn<br/>TypeScript]
    A -->|reszta| G[magazyn<br/>Go]
    T & G --> DB[(wspólny PostgreSQL)]
    T & G --> B[[inventory.events.v1]]
    B --> O
    B --> P[usługa płatności<br/>TypeScript]
```

Ostatni krok pokazuje, jak wygląda stopniowe przepisywanie usługi w praktyce. Każda z dwóch usług może działać poprawnie, a mimo to nie potrafić pracować razem z drugą.

Tę samą wymianę przeprowadziłem też na Kubernetesie, w całej platformie. Rolling update zastąpił usługę w TypeScripcie wersją w Go, podczas gdy klienci złożyli 315 zamówień, a kolejny przywrócił oryginał podczas następnych 343. Każde zamówienie zostało potwierdzone i opłacone dokładnie raz, a stan magazynu zmniejszył się dokładnie o tyle sztuk ([surowy wynik](results/2026-12-23-cluster.json)).

## Co poszłoby nie tak

Samo przepisanie kodu wymagało mniej pracy niż ustalenie, co oryginał gwarantował, choć nigdzie tego nie zapisano. Każdą z poniższych różnic łatwo przeoczyć w code review, a każda psuje działający system:

| Różnica                                                                                                 | Co by się stało                                                                                           |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Starszy pakiet `encoding/json` w Go nie rozróżnia wielkości liter w nazwach pól, a JavaScript rozróżnia | Jedna usługa przyjmuje wiadomość, którą druga odrzuca                                                     |
| JavaScript uznaje `1.0` i `1e3` za liczby całkowite, a pole typu całkowitego w Go ich nie przyjmuje     | Poprawne zamówienia są odkładane jako błędne                                                              |
| Parser w Go przyjmuje UUID w nawiasach klamrowych albo bez myślników, a Zod go odrzuca                  | W odpowiedziach są identyfikatory, które inne usługi odrzucają                                            |
| Oba klienty Kafki domyślnie inaczej dzielą partycje między instancje                                    | Nowa instancja nie dołączy do grupy starej                                                                |
| `localeCompare` i porównanie bajtów inaczej ustawiają `a_b` i `a-b`                                     | Dwie instancje blokują te same dwa produkty w odwrotnej kolejności i czekają na siebie nawzajem           |
| Klient Kafki w Node.js pobiera nowe wiadomości tylko wtedy, gdy żaden handler nie pracuje               | Handler, który czeka przed ponowieniem, w Go jest nieszkodliwy, a w Node.js wstrzymuje wszystkie partycje |

Różnica z `localeCompare` była błędem oryginału. Przed [poprawką](https://github.com/MichalSalek/ecommerce-order-platform/commit/989f5a3) test obu wersji na wspólnych produktach (6.2 w [mixed.test.ts](conformance/mixed.test.ts)) wykazywał od 9 do 66 deadlocków w jednym uruchomieniu i trwał nawet minutę. Teraz nie ma żadnego i trwa kilka sekund. Żeby to zobaczyć, wpisz `eb626f6` jako commit wersji w TypeScripcie w [implementations.json](implementations.json).

Losowo zepsute wiadomości wykryły dwa błędy, których zabrakło na liście przypadków: gdy pole było podane dwa razy, wersja w Go oceniała pierwszą wartość, choć liczy się tylko ostatnia, a długość tekstu mierzyła w złej jednostce. Po poprawkach obie wersje zgadzają się co do wszystkich 16 000 wiadomości z czterech uruchomień.

## Co zmienia język

- **Czekanie.** W Go każda partycja ma własną gorutynę i wiadomość, której nie udało się przetworzyć, po prostu w niej czeka. Node.js ma jeden wątek i klienta Kafki z własnymi zasadami, więc to samo czekanie trzeba rozpisać: wstrzymaj partycję, rzuć błąd, pozwól klientowi cofnąć się do wiadomości, wznów po czasie. Działa to tak samo, ale trudniej się przekonać, że działa dobrze.
- **Sprawdzanie danych.** Zod opisuje zdarzenie w kilku linijkach, a TypeScript wyprowadza z tego typ. W Go najpierw jest typ, a zasady są kodem, dłuższym i bardziej dosłownym. Żaden kompilator nie widzi tego, co przychodzi z Kafki.
- **Zależności.** Usługa w Go to jeden plik binarny o rozmiarze 25 MB, z 39 modułami w środku. Wersja w TypeScripcie potrzebuje Node.js i około 170 pakietów, ale Nest i Prisma dały jej też stronę Swagger, zapytania SQL w trace'ach i narzędzie do schematu bazy, z których wersja w Go zrezygnowała.

## Co się nie zmienia

Architektura nie zależy od języka, więc wersja w Go opiera się na tych samych decyzjach:

| Decyzja                                                                                                                    | TypeScript                                                                                                              | Go                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Jeden warunkowy `UPDATE` na produkt, wszystko w jednej transakcji                                                          | [reservations.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/apps/inventory/src/reservations.ts) | [reservation.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/reservation/reservation.go)   |
| Wiadomość jest zapamiętana w tej samej transakcji co jej skutek (inbox)                                                    | [inbox.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/inbox.ts)           | [outbox.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/outbox.go), funkcja `Claim` |
| Zdarzenie zapisuje się razem ze zmianą, a wychodzi po niej, w kolejności (outbox)                                          | [relay.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/relay.ts)              | [relay.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/relay.go)                    |
| W czasie awarii usługa czeka, a wiadomość, której nie da się przetworzyć, trafia na dead-letter topic                      | [transient.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/transient.ts)   | [postgres.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/postgres/postgres.go)            |
| Przy zatrzymaniu usługa przestaje pobierać wiadomości, kończy rozpoczęte, wysyła ich zdarzenia i dopiero wtedy się wyłącza | [runtime.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/runtime.ts)          | [service.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/service/service.go)               |

Zmiana była więc niezauważalna dla wszystkich, którzy korzystają z usługi, i istotna dla tego, kto ją utrzymuje i za nią płaci.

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
- Czasy odpowiedzi na `GET /stock` w tym pomiarze zawierają do jednej milisekundy opóźnienia samego generatora ruchu. Generator jest już poprawiony, a pokaże to następny pomiar.

## Licencja

MIT
