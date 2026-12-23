# one-service-many-languages

[English](README.md) | **Polski**

> Ta sama usługa napisana w TypeScripcie i w Go, zestaw testów, który nie potrafi ich odróżnić, i pomiary tego, ile kosztuje różnica.

"Język programowania to szczegół implementacji" łatwo powiedzieć. Tutaj sprawdzam to w praktyce, a wynik może być negatywny: w działającym systemie, w trakcie obsługi ruchu, jedna usługa zostaje zastąpiona tą samą usługą w innym języku, a reszta systemu nie może tego zauważyć.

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
2. [conformance/service.test.ts](conformance/service.test.ts) ma test do każdego z tych zdań. Uruchamia kontener i rozmawia z nim przez HTTP, Kafkę i SQL, więc nic nie wie o kodzie w środku.
3. [conformance/mixed.test.ts](conformance/mixed.test.ts) idzie dalej. Uruchamia po jednej instancji każdej wersji **w tej samej grupie konsumentów i na tej samej bazie**, sprzedaje 300 sztuk sześciuset kupującym, a potem wymienia obie instancje po kolei, podczas gdy zamówienia wciąż napływają. Każde zamówienie i tak dostaje dokładnie jedną odpowiedź.

Trzeci krok pokazuje, jak wygląda stopniowe przepisywanie usługi w praktyce, i jest z nich najtrudniejszy. Każda z dwóch usług może działać poprawnie, a mimo to nie potrafić pracować razem z drugą.

## Co poszłoby nie tak

Samo przepisanie kodu wymagało mniej pracy niż ustalenie, co oryginał gwarantował, choć nigdzie tego nie zapisano. Każdą z poniższych różnic łatwo przeoczyć w code review, a każda psuje działający system:

| Różnica                                                                                             | Co by się stało                                                                                 |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Pierwsza biblioteka JSON w Go nie rozróżnia wielkości liter w nazwach pól, a JavaScript rozróżnia   | Jedna usługa przyjmuje wiadomość, którą druga odrzuca                                           |
| JavaScript uznaje `1.0` i `1e3` za liczby całkowite, a pole typu całkowitego w Go ich nie przyjmuje | Poprawne zamówienia trafiają na dead-letter topic                                               |
| Parser w Go przyjmuje UUID w nawiasach klamrowych albo bez myślników, a Zod go odrzuca              | W bazie są identyfikatory, których inne usługi nie przeczytają                                  |
| Klienci Kafki domyślnie inaczej dzielą partycje między instancje                                    | Nowa instancja w ogóle nie dołączy do grupy starej                                              |
| Klienci Kafki mogą inaczej liczyć hash klucza                                                       | Dwa zdarzenia jednego zamówienia trafiają na różne partycje i się wyprzedzają                   |
| `localeCompare` i porównanie bajtów inaczej ustawiają `a-b` i `aa`                                  | Dwie instancje blokują te same dwa produkty w odwrotnej kolejności i czekają na siebie nawzajem |
| Klient Kafki w Node czyta nowe wiadomości tylko wtedy, gdy żadna partycja nie jest zajęta           | Ponawianie wewnątrz handlera, nieszkodliwe w Go, w Node zatrzymuje wszystkie partycje           |

Dwie kolejne różnice wyszły dopiero po uruchomieniu testów na obu wersjach: znacznik czasu bez sekund, który moja wersja w Go przyjmowała, i pole podane dwa razy, które odrzucała. Wiersz o `localeCompare` skończył się [zmianą w oryginale](https://github.com/MichalSalek/ecommerce-order-platform/commit/989f5a3): kolejność blokad jest częścią umowy między instancjami, więc nie może zależeć od ustawień językowych.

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

**Zależności.** Usługa w Go to jeden plik o rozmiarze 25 MB na prawie pustym obrazie, z 39 modułami w środku. Wersja w TypeScripcie potrzebuje Node.js i 187 pakietów, ale Nest i Prisma dały jej też stronę Swagger, zapytania SQL w śladach i narzędzie do schematu bazy, z których wersja w Go zrezygnowała.

## Ile to kosztuje

<!-- results -->
<!-- /results -->

Jak to czytać:

- **Odpowiedzi są takie same, ale koszt jest inny.** Usługa w Go wykonuje tę samą pracę za ułamek czasu procesora i pamięci. Gdy procesora jest dużo, tego nie widać. Przy ćwierci procesora, co w klastrach jest częstym ustawieniem, decyduje to o liczbie instancji, za które się płaci.
- **Większa szybkość nie oznaczała szybszych odpowiedzi.** Obie wersje szukają nowych zdarzeń do wysłania, a gdy ich nie ma, czekają 100 ms. Usługa w Go kończy wcześniej, nie znajduje kolejnych zdarzeń i częściej czeka, dlatego przy umiarkowanym ruchu jej odpowiedzi mogą przychodzić później. Wynika to z architektury, więc zmiana języka tego nie poprawi.
- **To porównanie dwóch zestawów narzędzi, a nie samych języków.** Usługa w TypeScripcie używa frameworka i ORM, a usługa w Go nie. Wersja w czystym Node.js byłaby gdzieś pomiędzy.

Język był więc szczegółem dla wszystkich, którzy korzystają z usługi, i prawdziwym wyborem dla tego, kto ją utrzymuje i za nią płaci.

## Uruchomienie

Potrzebne są: Docker, Node.js 24, Go 1.27 do generatora ruchu, a do pomiarów także Linux.

```bash
npm ci
npm run images           # buduje każdą wersję z commita podanego w implementations.json
npm run conformance      # obie wersje osobno, potem obie razem
npm run bench            # około 30 minut na nieobciążonym komputerze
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
