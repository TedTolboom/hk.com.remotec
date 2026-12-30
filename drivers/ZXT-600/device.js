'use strict';

const RemotecAcDevice = require('../../lib/RemotecAcDevice');

// Documentation: http://Products.Z-WaveAlliance.org/ProductManual/File?folder=&filename=Manuals/2553/BW8490_Installation_Guide_201700807.pdf
class ZXT600 extends RemotecAcDevice {

  get model() {
    return {
      modeVersion: 3,
      fanVersion: 4,
      fanField: 'Properties1',
      setpointTypes: { 'Auto Changeover': 'not supported' },
    };
  }

}

module.exports = ZXT600;
