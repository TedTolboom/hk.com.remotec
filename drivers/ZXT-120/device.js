'use strict';

const RemotecAcDevice = require('../../lib/RemotecAcDevice');

class ZXT120 extends RemotecAcDevice {

  get model() {
    return {
      modeVersion: 2,
      fanVersion: 2,
      fanField: 'Level',
      temperaturePollSetting: 'poll_interval_TEMPERATURE',
    };
  }

}

module.exports = ZXT120;
