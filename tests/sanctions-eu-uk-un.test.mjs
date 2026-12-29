import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  EU_SOURCE,
  EU_XML_URL,
  EU_EMPTY_ERROR,
  parseEuXmlStream,
  fetchEuEntries,
  ingestEuEntries,
} from '../scripts/_eu-sanctions.mjs';
import {
  UK_SOURCE,
  UK_XML_URL,
  UK_EMPTY_ERROR,
  parseUkDateMs,
  parseUkXmlStream,
  fetchUkEntries,
  ingestUkEntries,
} from '../scripts/_uk-sanctions.mjs';
import {
  UN_SOURCE,
  UN_XML_URL,
  UN_EMPTY_ERROR,
  parseUnXmlStream,
  fetchUnEntries,
  ingestUnEntries,
} from '../scripts/_un-sanctions.mjs';
import { mergeSanctionEntries } from '../scripts/_sema-sanctions.mjs';

const EU_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<export xmlns="http://eu.europa.ec/fpi/fsd/export" generationDate="2026-12-10T15:54:36.135+01:00">
  <sanctionEntity designationDate="2022-02-23" unitedNationId="TAi.002" euReferenceNumber="EU.27.28" logicalId="13">
    <remark>Senior official subject to asset freeze.</remark>
    <regulation publicationDate="2022-02-25" entryIntoForceDate="2022-02-25" numberTitle="2022/330 (OJ L51)" programme="RUS" logicalId="348"/>
    <subjectType code="person" classificationCode="P"/>
    <nameAlias firstName="Ivan" lastName="Petrov" wholeName="Ivan Petrov" nameLanguage="EN" strong="true"/>
    <nameAlias wholeName="Иван Петров" nameLanguage="RU" strong="true"/>
    <citizenship countryIso2Code="RU" countryDescription="RUSSIAN FEDERATION"/>
    <birthdate birthdate="1975-05-14" dayOfMonth="14" monthOfYear="5" year="1975" countryIso2Code="00" countryDescription="UNKNOWN"/>
  </sanctionEntity>
  <sanctionEntity designationDate="2023-06-23" unitedNationId="" euReferenceNumber="EU.4198.83" logicalId="107840">
    <remark>Defense supplier.</remark>
    <regulation publicationDate="2023-06-23" entryIntoForceDate="2023-06-24" numberTitle="2023/1216" programme="IRN" logicalId="161780"/>
    <subjectType code="enterprise" classificationCode="E"/>
    <nameAlias wholeName="Tehran Aero Systems LLC" nameLanguage="EN" strong="true"/>
    <nameAlias wholeName="TAS Corp" nameLanguage="" strong="true"/>
    <address city="Tehran" countryIso2Code="IR" countryDescription="IRAN"/>
    <identification identificationTypeCode="regnumber" countryIso2Code="IR" number="IR-REG-998877"/>
    <identification identificationTypeCode="imo" number="IMO 9562233"/>
  </sanctionEntity>
</export>`;

const UK_FIXTURE = `<?xml version="1.0" encoding="utf-8"?>
<Designations>
  <DateGenerated>11/12/2026</DateGenerated>
  <Designation>
    <LastUpdated>04/08/2026</LastUpdated>
    <DateDesignated>29/06/2012</DateDesignated>
    <UniqueID>AFG0001</UniqueID>
    <UNReferenceNumber>TAi.002</UNReferenceNumber>
    <Names>
      <Name>
        <Name1>Ivan</Name1>
        <Name6>Petrov</Name6>
        <NameType>Primary Name</NameType>
      </Name>
      <Name>
        <Name6>I. Petrov</Name6>
        <NameType>Alias</NameType>
      </Name>
    </Names>
    <NonLatinNames>
      <NonLatinName>
        <NameNonLatinScript>Иван Петров</NameNonLatinScript>
      </NonLatinName>
    </NonLatinNames>
    <RegimeName>The Russia (Sanctions) (EU Exit) Regulations 2019</RegimeName>
    <IndividualEntityShip>Individual</IndividualEntityShip>
    <SanctionsImposed>Asset freeze|Travel Ban</SanctionsImposed>
    <Addresses>
      <Address><AddressCountry>Russia</AddressCountry></Address>
    </Addresses>
    <IndividualDetails>
      <Individual>
        <DOBs><DOB>14/05/1975</DOB></DOBs>
        <Nationalities><Nationality>Russian</Nationality></Nationalities>
      </Individual>
    </IndividualDetails>
  </Designation>
  <Designation>
    <LastUpdated>18/12/2025</LastUpdated>
    <DateDesignated>03/10/2024</DateDesignated>
    <UniqueID>RUS0075</UniqueID>
    <Names>
      <Name>
        <Name6>Shadow Tanker One</Name6>
        <NameType>Primary name</NameType>
      </Name>
    </Names>
    <RegimeName>The Russia (Sanctions) (EU Exit) Regulations 2019</RegimeName>
    <IndividualEntityShip>Ship</IndividualEntityShip>
    <SanctionsImposed>Prohibition of port entry</SanctionsImposed>
    <ShipDetails>
      <Ship>
        <IMONumbers><IMONumber>IMO9562233</IMONumber></IMONumbers>
        <CurrentBelievedFlagOfShips><CurrentBelievedFlagOfShip>Comoros</CurrentBelievedFlagOfShip></CurrentBelievedFlagOfShips>
      </Ship>
    </ShipDetails>
  </Designation>
</Designations>`;

const UN_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST dateGenerated="2026-12-11T00:00:05.405Z">
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>6907993</DATAID>
      <FIRST_NAME>IVAN</FIRST_NAME>
      <SECOND_NAME>PETROV</SECOND_NAME>
      <UN_LIST_TYPE>Taliban</UN_LIST_TYPE>
      <REFERENCE_NUMBER>TAi.002</REFERENCE_NUMBER>
      <LISTED_ON>2022-02-20</LISTED_ON>
      <COMMENTS1>Listed under UNSCR.</COMMENTS1>
      <NATIONALITY><VALUE>Russia</VALUE></NATIONALITY>
      <LAST_DAY_UPDATED><VALUE>2024-01-10</VALUE></LAST_DAY_UPDATED>
      <INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Vanya Petrov</ALIAS_NAME></INDIVIDUAL_ALIAS>
      <INDIVIDUAL_DATE_OF_BIRTH><DATE>1975-05-14</DATE></INDIVIDUAL_DATE_OF_BIRTH>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <DATAID>6908402</DATAID>
      <FIRST_NAME>Minsk Defense Works</FIRST_NAME>
      <UN_LIST_TYPE>Iran</UN_LIST_TYPE>
      <REFERENCE_NUMBER>IRe.099</REFERENCE_NUMBER>
      <LISTED_ON>2024-06-30</LISTED_ON>
      <COMMENTS1>Linked to vessel IMO 9562233.</COMMENTS1>
      <ENTITY_ALIAS><QUALITY>a.k.a.</QUALITY><ALIAS_NAME>MDW Belarus</ALIAS_NAME></ENTITY_ALIAS>
      <ENTITY_ADDRESS><COUNTRY>Belarus</COUNTRY></ENTITY_ADDRESS>
    </ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

function chunkedStream(text, chunkSize = 64) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, i + chunkSize));
      }
      controller.close();
    },
  });
}

describe('EU FSF sanctions ingest', () => {
  it('stream-parses EU XML into canonical entries with identifiers and DOBs', async () => {
    const parsed = await parseEuXmlStream(chunkedStream(EU_FIXTURE, 48));
    assert.equal(parsed.records.length, 2);
    assert.equal(parsed.publishedAtMs, Date.parse('2026-12-10T15:54:36.135+01:00'));

    const [person, enterprise] = parsed.records;
    assert.equal(person.id, `${EU_SOURCE}:13`);
    assert.equal(person.name, 'Ivan Petrov');
    assert.equal(person.entityType, 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL');
    assert.deepEqual(person.countryCodes, ['RU']);
    assert.deepEqual(person.programs, ['EU-RUS']);
    assert.deepEqual(person.sourceLists, [EU_SOURCE]);
    assert.ok(person._identifiers.includes('eu:13'));
    assert.ok(person._identifiers.includes('euref:EU2728'));
    assert.ok(person._identifiers.includes('un:TAI002'));
    assert.deepEqual(person._dobs, ['1975-05-14']);
    assert.deepEqual(person._aliases, ['Иван Петров']);

    assert.equal(enterprise.id, `${EU_SOURCE}:107840`);
    assert.equal(enterprise.entityType, 'SANCTIONS_ENTITY_TYPE_ENTITY');
    assert.deepEqual(enterprise.countryCodes, ['IR']);
    assert.deepEqual(enterprise.programs, ['EU-IRN']);
    assert.ok(enterprise._identifiers.includes('imo:9562233'));
    assert.ok(enterprise._identifiers.includes('regnum:IR:IRREG998877'));
  });

  it('rejects untrusted hosts and oversized streams', async () => {
    await assert.rejects(() => fetchEuEntries({ url: 'https://evil.example/eu.xml' }), /UNTRUSTED_SOURCE_HOST/);
    await assert.rejects(() => parseEuXmlStream(chunkedStream(EU_FIXTURE, 32), { maxBytes: 100 }), /RESPONSE_TOO_LARGE/);
    const empty = await ingestEuEntries({
      fetchFn: async () => new Response('<export></export>', { status: 200 }),
    });
    assert.equal(empty.error, EU_EMPTY_ERROR);
  });
});

describe('UK FCDO sanctions ingest', () => {
  it('stream-parses UK XML including DD/MM/YYYY dates and vessel flag separation', async () => {
    assert.equal(parseUkDateMs('11/12/2026'), Date.UTC(2026, 11, 11));
    assert.equal(parseUkDateMs('31/02/2026'), 0);

    const parsed = await parseUkXmlStream(chunkedStream(UK_FIXTURE, 64));
    assert.equal(parsed.records.length, 2);
    assert.equal(parsed.publishedAtMs, Date.UTC(2026, 11, 11));

    const [person, ship] = parsed.records;
    assert.equal(person.id, `${UK_SOURCE}:AFG0001`);
    assert.equal(person.name, 'Ivan Petrov');
    assert.equal(person.entityType, 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL');
    assert.deepEqual(person.countryCodes, ['RU']);
    assert.deepEqual(person.programs, ['UK-RUSSIA']);
    assert.deepEqual(person.sourceLists, [UK_SOURCE]);
    assert.ok(person._identifiers.includes('uk:AFG0001'));
    assert.ok(person._identifiers.includes('un:TAI002'));
    assert.deepEqual(person._dobs, ['1975-05-14']);
    assert.ok(person._aliases.includes('Иван Петров'));

    assert.equal(ship.id, `${UK_SOURCE}:RUS0075`);
    assert.equal(ship.entityType, 'SANCTIONS_ENTITY_TYPE_VESSEL');
    assert.deepEqual(ship.countryCodes, []);
    assert.equal(ship._flagCode, 'KM');
    assert.ok(ship._identifiers.includes('imo:9562233'));
  });

  it('rejects untrusted hosts and reports empty feed as error', async () => {
    await assert.rejects(() => fetchUkEntries({ url: 'https://evil.example/uk.xml' }), /UNTRUSTED_SOURCE_HOST/);
    const empty = await ingestUkEntries({
      fetchFn: async () => new Response('<Designations></Designations>', { status: 200 }),
    });
    assert.equal(empty.error, UK_EMPTY_ERROR);
  });
});

describe('UN Security Council sanctions ingest', () => {
  it('follows 302 redirect to trusted Azure blob each run and parses individuals & entities', async () => {
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, redirect: init.redirect });
      if (url === UN_XML_URL) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://unsolprodfiles.blob.core.windows.net/public/consolidated.xml?sig=fresh' },
        });
      }
      return new Response(chunkedStream(UN_FIXTURE, 64), { status: 200 });
    };

    const parsed = await fetchUnEntries({ fetchFn });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].redirect, 'manual');
    assert.equal(calls[1].redirect, 'error');
    assert.equal(parsed.records.length, 2);
    assert.equal(parsed.publishedAtMs, Date.parse('2026-12-11T00:00:05.405Z'));

    const [person, entity] = parsed.records;
    assert.equal(person.id, `${UN_SOURCE}:TAi.002`);
    assert.equal(person.name, 'IVAN PETROV');
    assert.equal(person.entityType, 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL');
    assert.deepEqual(person.countryCodes, ['RU']);
    assert.deepEqual(person.programs, ['UN-TALIBAN']);
    assert.ok(person._identifiers.includes('un:TAI002'));
    assert.deepEqual(person._dobs, ['1975-05-14']);

    assert.equal(entity.id, `${UN_SOURCE}:IRe.099`);
    assert.equal(entity.entityType, 'SANCTIONS_ENTITY_TYPE_ENTITY');
    assert.deepEqual(entity.countryCodes, ['BY']);
    assert.ok(entity._identifiers.includes('un:IRE099'));
    assert.ok(!entity._identifiers.includes('imo:9562233'), 'must not extract vessel IMOs from free-text comments on entities');
  });

  it('rejects truncated or malformed XML across EU, UK, and UN parsers', async () => {
    await assert.rejects(() => parseEuXmlStream('<export><sanctionEntity logicalId="1"><nameAlias wholeName="X"/></sanctionEntity>'), /EU_XML_INCOMPLETE/);
    await assert.rejects(() => parseUkXmlStream('<Designations><Designation><UniqueID>A1</UniqueID></Designation>'), /UK_XML_INCOMPLETE/);
    await assert.rejects(() => parseUnXmlStream('<CONSOLIDATED_LIST><ENTITIES><ENTITY><REFERENCE_NUMBER>X1</REFERENCE_NUMBER></ENTITY></ENTITIES>'), /UN_XML_INCOMPLETE/);
  });

  it('maps UK nationality demonyms even when no address is present', async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?><Designations><DateGenerated>11/12/2026</DateGenerated><Designation>
      <UniqueID>IRN9999</UniqueID><Names><Name><Name1>Ali</Name1><Name6>Reza</Name6><NameType>Primary Name</NameType></Name></Names>
      <RegimeName>The Iran (Sanctions) Regulations 2023</RegimeName><IndividualEntityShip>Individual</IndividualEntityShip>
      <IndividualDetails><Individual><Nationalities><Nationality>Iranian</Nationality></Nationalities></Individual></IndividualDetails>
    </Designation></Designations>`;
    const parsed = await parseUkXmlStream(xml);
    assert.equal(parsed.records.length, 1);
    assert.deepEqual(parsed.records[0].countryCodes, ['IR']);
  });

  it('rejects redirects to untrusted hosts and reports empty feed as error', async () => {
    await assert.rejects(() => fetchUnEntries({
      fetchFn: async () => new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/consolidated.xml' },
      }),
    }), /UNTRUSTED_REDIRECT_HOST/);

    const empty = await ingestUnEntries({
      fetchFn: async () => new Response('<CONSOLIDATED_LIST></CONSOLIDATED_LIST>', { status: 200 }),
    });
    assert.equal(empty.error, UN_EMPTY_ERROR);
  });
});

describe('cross-list deduplication across OFAC, EU, UK, and UN', () => {
  it('merges one entity listed on OFAC + EU + UK + UN into a single record with all authorities attached', async () => {
    const eu = (await parseEuXmlStream(EU_FIXTURE)).records;
    const uk = (await parseUkXmlStream(UK_FIXTURE)).records;
    const un = (await parseUnXmlStream(UN_FIXTURE)).records;
    const ofac = [{
      id: 'SDN:555',
      name: 'Ivan Petrov',
      entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
      countryCodes: ['RU'],
      countryNames: ['Russia'],
      programs: ['RUSSIA-EO14024'],
      sourceLists: ['SDN'],
      effectiveAt: String(Date.UTC(2022, 1, 24)),
      isNew: false,
      note: 'OFAC SDN designation',
      _aliases: [],
      _identifiers: [],
      _dobs: ['1975-05-14'],
    }];

    const merged = mergeSanctionEntries({ ofac, un, eu, uk });
    const ivan = merged.find((e) => e.id === 'SDN:555');
    assert.ok(ivan, 'OFAC primary record must remain anchor');
    assert.deepEqual([...ivan.sourceLists].sort(), ['SDN', EU_SOURCE, UK_SOURCE, UN_SOURCE].sort());
    assert.ok(ivan.programs.includes('RUSSIA-EO14024'));
    assert.ok(ivan.programs.includes('EU-RUS'));
    assert.ok(ivan.programs.includes('UK-RUSSIA'));
    assert.ok(ivan.programs.includes('UN-TALIBAN'));
    assert.equal(merged.filter((e) => /petrov/i.test(e.name)).length, 1);
  });

  it('prevents false merge when individuals share a name but have conflicting DOBs', () => {
    const merged = mergeSanctionEntries({
      ofac: [{
        id: 'SDN:101',
        name: 'John Smith',
        entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
        countryCodes: ['RU'],
        countryNames: ['Russia'],
        programs: ['RUSSIA-EO14024'],
        sourceLists: ['SDN'],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: [],
        _dobs: ['1970-01-01'],
      }],
      eu: [{
        id: 'eu-fsf:202',
        name: 'John Smith',
        entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
        countryCodes: ['IR'],
        countryNames: ['Iran'],
        programs: ['EU-IRN'],
        sourceLists: [EU_SOURCE],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: ['eu:202'],
        _dobs: ['1985-06-15'],
      }],
    });
    assert.equal(merged.length, 2);
  });

  it('merges across different identifier namespaces via name while blocking same-namespace identifier conflicts', () => {
    const merged = mergeSanctionEntries({
      ofac: [{
        id: 'SDN:301',
        name: 'Northern Star Shipping',
        entityType: 'SANCTIONS_ENTITY_TYPE_VESSEL',
        countryCodes: [],
        countryNames: [],
        programs: ['IRAN'],
        sourceLists: ['SDN'],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: ['imo:1111111'],
      }],
      uk: [
        {
          id: 'uk-fcdo:VES1',
          name: 'Northern Star Shipping',
          entityType: 'SANCTIONS_ENTITY_TYPE_VESSEL',
          countryCodes: [],
          countryNames: [],
          programs: ['UK-IRAN'],
          sourceLists: [UK_SOURCE],
          effectiveAt: '0',
          isNew: false,
          note: '',
          _aliases: [],
          _identifiers: ['uk:VES1', 'imo:2222222'], // conflicting IMO!
        },
      ],
    });
    assert.equal(merged.length, 2, 'conflicting IMO numbers must not merge');
  });

  it('keeps entities with same numeric ID under different identifier types or issuers separate', () => {
    const merged = mergeSanctionEntries({
      eu: [{
        id: 'eu-fsf:1',
        name: 'Alpha Trade GmbH',
        entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
        countryCodes: ['DE'],
        countryNames: ['Germany'],
        programs: ['EU-RUS'],
        sourceLists: [EU_SOURCE],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: ['eu:1', 'taxid:DE:12345678'],
      }],
      uk: [{
        id: 'uk-fcdo:2',
        name: 'Beta Holdings Ltd',
        entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
        countryCodes: ['GB'],
        countryNames: ['United Kingdom'],
        programs: ['UK-RUSSIA'],
        sourceLists: [UK_SOURCE],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: ['uk:2', 'regnum:GB:12345678'],
      }],
    });
    assert.equal(merged.length, 2, 'qualified taxid vs regnum must not collide');
  });

  it('preserves country evidence from every matched record and blocks disjoint-country individual homonyms', () => {
    const merged = mergeSanctionEntries({
      ofac: [{
        id: 'SDN:700',
        name: 'Vostok Logistics LLC',
        entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
        countryCodes: ['RU'],
        countryNames: ['Russia'],
        programs: ['RUSSIA-EO14024'],
        sourceLists: ['SDN'],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: [],
      }],
      eu: [
        {
          id: 'eu-fsf:701',
          name: 'Vostok Logistics LLC',
          entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
          countryCodes: ['BY'],
          countryNames: ['Belarus'],
          programs: ['EU-BLR'],
          sourceLists: [EU_SOURCE],
          effectiveAt: '0',
          isNew: false,
          note: '',
          _aliases: [],
          _identifiers: ['eu:701'],
        },
        {
          id: 'eu-fsf:702',
          name: 'Alexey Sokolov',
          entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
          countryCodes: ['RU'],
          countryNames: ['Russia'],
          programs: ['EU-RUS'],
          sourceLists: [EU_SOURCE],
          effectiveAt: '0',
          isNew: false,
          note: '',
          _aliases: [],
          _identifiers: ['eu:702'],
          _dobs: [],
        },
      ],
      uk: [{
        id: 'uk-fcdo:703',
        name: 'Alexey Sokolov',
        entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
        countryCodes: ['IR'],
        countryNames: ['Iran'],
        programs: ['UK-IRAN'],
        sourceLists: [UK_SOURCE],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: ['uk:703'],
        _dobs: [],
      }],
    });
    const vostok = merged.find((e) => e.id === 'SDN:700');
    assert.ok(vostok);
    assert.deepEqual(vostok.countryCodes, ['BY', 'RU']);
    assert.deepEqual(vostok.countryNames, ['Belarus', 'Russia']);
    const sokolovs = merged.filter((e) => e.name === 'Alexey Sokolov');
    assert.equal(sokolovs.length, 2, 'individuals with disjoint countries and no DOB must not merge on name alone');
  });

  it('merges same company with different-issuer regnums and same-DOB individuals across different countries', () => {
    const merged = mergeSanctionEntries({
      ofac: [{
        id: 'SDN:800',
        name: 'Elena Volkova',
        entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
        countryCodes: ['GB'],
        countryNames: ['United Kingdom'],
        programs: ['RUSSIA-EO14024'],
        sourceLists: ['SDN'],
        effectiveAt: '0',
        isNew: false,
        note: '',
        _aliases: [],
        _identifiers: [],
        _dobs: ['1975-05-14'],
      }],
      eu: [
        {
          id: 'eu-fsf:801',
          name: 'Elena Volkova',
          entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
          countryCodes: ['RU'],
          countryNames: ['Russia'],
          programs: ['EU-RUS'],
          sourceLists: [EU_SOURCE],
          effectiveAt: '0',
          isNew: false,
          note: '',
          _aliases: [],
          _identifiers: ['eu:801'],
          _dobs: ['1975-05-14'],
        },
        {
          id: 'eu-fsf:802',
          name: 'EuroTrade Maritime GmbH',
          entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
          countryCodes: ['DE'],
          countryNames: ['Germany'],
          programs: ['EU-RUS'],
          sourceLists: [EU_SOURCE],
          effectiveAt: '0',
          isNew: false,
          note: '',
          _aliases: [],
          _identifiers: ['eu:802', 'regnum:DE:111111'],
        },
      ],
      uk: [
        {
          id: 'uk-fcdo:803',
          name: 'EuroTrade Maritime GmbH',
          entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
          countryCodes: ['GB'],
          countryNames: ['United Kingdom'],
          programs: ['UK-RUSSIA'],
          sourceLists: [UK_SOURCE],
          effectiveAt: '0',
          isNew: false,
          note: '',
          _aliases: [],
          _identifiers: ['uk:803', 'regnum:GB:222222'],
        },
        {
          id: 'uk-fcdo:804',
          name: 'EuroTrade Maritime GmbH',
          entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
          countryCodes: ['DE'],
          countryNames: ['Germany'],
          programs: ['UK-RUSSIA'],
          sourceLists: [UK_SOURCE],
          effectiveAt: '0',
          isNew: false,
          note: '',
          _aliases: [],
          _identifiers: ['uk:804', 'regnum:DE:999999'],
        },
      ],
    });
    const elena = merged.filter((e) => e.name === 'Elena Volkova');
    assert.equal(elena.length, 1, 'matching exact DOB must merge even when address and citizenship countries differ');
    assert.deepEqual(elena[0].countryCodes, ['GB', 'RU']);

    const euroTrades = merged.filter((e) => e.name === 'EuroTrade Maritime GmbH');
    assert.equal(euroTrades.length, 2, 'different-issuer regnum merges, same-issuer conflicting regnum stays separate');
    const mergedCompany = euroTrades.find((e) => e.id === 'eu-fsf:802');
    assert.ok(mergedCompany.sourceLists.includes(UK_SOURCE));
    assert.ok(mergedCompany._identifiers.includes('regnum:GB:222222'));
  });
});
